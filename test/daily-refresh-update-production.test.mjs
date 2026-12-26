import { memoryRecoveryScheduler } from "./fixtures/isolated-update-schedulers.mjs";
import { createUpgradeBookmarkWriter } from "./fixtures/upgrade-bookmark-writer.mjs";
import assert from "node:assert/strict";
import { createHash as boundaryHash } from "node:crypto";
import { createWindowsUpdateBridgeGuard as boundaryGuard } from "../operations/windows-update-bridge.mjs";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { injectRenameFaults, injectUnlinkFaults, isDailyUpdateReceipt, isRecoveryFence, refusedThenRemoved,
  refusedThenReplaced } from "./helpers/rename-faults.mjs";
import { cmdDrain, cmdHealth, cmdRollback, cmdUpdate } from "../brain.mjs";
import * as brainCli from "../brain.mjs";
import { previewSupportJournal, recordSupportEvent } from "../support-journal.mjs";
import {
  buildDailyRefreshDefinition,
  dailyRefreshUpdateTransactionPath,
  readDailyRefreshUpdateTransaction,
} from "../operations/daily-refresh-scheduler.mjs";

const PRODUCT_VERSION = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
).version;

function manifestFixture() {
  return {
    client: { slug: "fixture", timezone: "UTC" },
    brain: { version: "0.4.7", domain: "brain.example.invalid", worker_name: "fixture-brain" },
    infrastructure: {
      cloudflare: {
        account_id: "1".repeat(32),
        auth_profile: `financial-brain-${"2".repeat(24)}`,
        storage: "d1",
        d1_database_id: "11111111-2222-4333-8444-555555555555",
        vectorize_index: "fixture-index",
      },
    },
    corpora: { google_drive: { enabled: true } },
    operations: { daily_refresh: { enabled: true, timezone: "UTC" } },
  };
}

function dailyPlan(manifestPath) {
  return {
    schema_version: 1,
    identity: { id: "v1-0123456789abcdef", principal: "sid:S-1-5-21-fixture" },
    manifest_path: manifestPath,
    manifest_path_hash: "sha256:path",
    manifest_content_hash: "sha256:content",
    source_plan_hash: "sha256:sources",
    platform: "win32",
    enabled: true,
    ready: true,
    timezone_matches_machine: true,
    unsupported_sources: 0,
    cron: "0 9 * * *",
    timezone: "UTC",
    max_runtime_minutes: 45,
    sources: [{
      key: "google_drive", class: "machine-pull", owner: "daily-task", status: "ready", enabled: true,
      run_key: "google_drive", source_names: ["drive"],
    }],
  };
}

function productionHarness(manifestPath, {
  failStage = () => null,
  failRestore = false,
  registeredDefinitionDrift = false,
  legacyWindowsDefinition = false,
  registeredDailyTimeLimit = null,
  postUpdateReconciliationError = null,
  activeDailyTransaction = true,
  corruptRecoveryReceiptBeforePostUpdateError = false,
} = {}) {
  const events = [];
  const finish = [];
  const completions = [];
  const home = dirname(manifestPath);
  const machineLockRoot = join(home, "machine-locks");
  const plan = dailyPlan(manifestPath);
  if (legacyWindowsDefinition || registeredDailyTimeLimit) plan.identity.principal = "sid:S-1-5-21-101-202-303-1001";
  const nativeOptions = {
    platform: "win32",
    nodePath: String.raw`C:\Runtime\node.exe`,
    brainPath: String.raw`C:\Runtime\brain.mjs`,
    runnerPath: String.raw`C:\Runtime\daily-refresh-run.mjs`,
  };
  let state = activeDailyTransaction
    ? {
        exists: true,
        owned: true,
        enabled: true,
        definition: buildDailyRefreshDefinition(registeredDefinitionDrift
          ? { ...plan, source_plan_hash: "sha256:registered-sources" }
          : plan, registeredDefinitionDrift
          ? { ...nativeOptions, nodePath: String.raw`C:\OldRuntime\node.exe`, includeOwnerLogon: !legacyWindowsDefinition }
          : { ...nativeOptions, includeOwnerLogon: Boolean(registeredDailyTimeLimit) }),
      }
    : { exists: false, owned: false, enabled: false, definition: null };
  if (registeredDailyTimeLimit) {
    const definition = state.definition;
    const { task_enabled, ...immutable } = definition.native_contract;
    immutable.execution_time_limit = registeredDailyTimeLimit;
    state.definition = {
      ...definition,
      serialized: definition.serialized.replace(/<ExecutionTimeLimit>.*?<\/ExecutionTimeLimit>/u,
        `<ExecutionTimeLimit>${registeredDailyTimeLimit}</ExecutionTimeLimit>`),
      native_contract: { ...immutable, task_enabled },
      native_definition_hash: "sha256:" + boundaryHash("sha256").update(JSON.stringify(immutable)).digest("hex"),
    };
  }
  let planCalls = 0;
  let d1Version = "0.4.7";
  const adapter = {
    read: () => state,
    setEnabled: (_identity, enabled) => {
      events.push(`schedule:${enabled}`);
      if (enabled && failRestore) throw new Error("fixture native restore failed");
      state = { ...state, enabled };
    },
    install: (definition) => {
      events.push("schedule:install");
      state = { exists: true, owned: true, enabled: true, definition };
    },
  };
  const bookmarkWriter = createUpgradeBookmarkWriter();
  const upgradeOptions = {
    saveUpgradeBookmark: bookmarkWriter.saveUpgradeBookmark,
    resolveAccount: async () => ({ id: "1".repeat(32) }),
    d1Query: async (_account, _database, sql, params = []) => {
      // Supply the complete typed writer reading used by the real cutover proof.
      if (/SELECT vector_drain_lease_owner/u.test(sql)) return { results: [{ owner: null, expires_at: null, in_flight: 0 }] };
      if (/SELECT has_documents/u.test(sql)) return { results: [{ has_documents: 0, had_documents: 0 }] };
      if (sql === "ALTER TABLE fixture_records ADD COLUMN migrated INTEGER") {
        events.push("migration:statement-dispatched");
        if (failStage() === "migration") throw new Error("fixture migration failure");
        return { results: [] };
      }
      if (/sqlite_master/iu.test(sql)) return { results: [{ name: "install_state" }] };
      if (/SELECT \* FROM install_state/iu.test(sql)) {
        events.push("install-state-preflight");
        if (failStage() === "preflight") throw new Error("fixture preflight refusal");
        return { results: [{ client_slug: "fixture", product_version: d1Version, schema_version: 11 }] };
      }
      if (/UPDATE install_state/iu.test(sql)) {
        d1Version = params[1];
        events.push("d1-version");
        return { results: [] };
      }
      if (/SELECT product_version/iu.test(sql)) return { results: [{ product_version: d1Version }] };
      if (/INSERT INTO upgrade_runs/iu.test(sql)) events.push(`history:${params[4]}`);
      return { results: [] };
    },
    cf: async () => ({ bookmark: "fixture-production-bookmark" }),
    readUpdateBacklog: async () => ({ pending: 0 }),
    cmdDeploy: async (_path, options) => {
      const stage = options.pauseVectorDrainForUpgrade ? "paused" : "active";
      events.push(`deploy:${stage}`);
      if (failStage() === `deploy:${stage}`) throw new Error(`fixture ${stage} deployment failure`);
    },
    cmdHealth: async (_path, options) => {
      const stage = options.expectDrainMode === "paused-for-upgrade"
        ? "paused"
        : options.reachOnly ? "active-cutover" : "active-final";
      events.push(`health:${stage}`);
      if (failStage() === `health:${stage}`) throw new Error(`fixture ${stage} health failure`);
    },
    waitForVectorDrainQuiescence: async () => { events.push("writer-wait"); },
    cmdMigrate: async () => {
      events.push("migration");
      await upgradeOptions.d1Query("1".repeat(32), "11111111-2222-4333-8444-555555555555",
        "ALTER TABLE fixture_records ADD COLUMN migrated INTEGER");
    },
    cmdBootstrap: async () => {
      events.push("bootstrap");
      return { epoch: 1, total: 0, confirmed: 0, remaining: 0, rounds: 1, complete: true, vector_ready: true };
    },
    reconcileWorkerProviderSecrets: async () => { events.push("provider-reconcile"); },
    cmdDrain: async (_path, options) => {
      assert.equal(options.retryPausedCorpusPropagation, true);
      events.push("convergence");
      if (failStage() === "convergence") throw new Error("fixture convergence failure");
    },
    cmdTest: async (_path, options) => {
      events.push("acceptance");
      options.onOwnerAcceptance({ passed: true, results: [{ name: "health responds", status: "pass" }] });
    },
  };
  const options = {
    discoverInstalledManifest: () => ({ path: manifestPath, source: "remembered" }),
    readUpdateBacklog: async () => ({ pending: 0 }),
    adoptCloudflareAuthProfile: async () => {},
    withCloudflareControl: async (action) => action(),
    answerKeyOptions: {
      cf: async (path, init) => {
        events.push("answer-key:names");
        assert.equal(path, `/accounts/${"1".repeat(32)}/workers/scripts/fixture-brain/secrets`);
        assert.equal(init?.method ?? "GET", "GET");
        return [{ name: "ANTHROPIC_API_KEY", type: "secret_text" }];
      },
    },
    cmdVerify: async () => { events.push("verification"); },
    upgradeOptions,
    reconcileExistingOwnerAgents: null,
    writeClaudeWorkspaceGuideAfterUpdate: null,
    installTechnicianSkills: () => [{ root: ".codex", status: "verified" }],
    reportSkillRefreshOk: () => {},
    reportSkillRefreshWarning: () => {},
    reportUpdateFinish: (message) => finish.push(message),
    reportUpdateCompletion: result => { completions.push(result); console.log(result.message); },
    // Keep composed self-checks inside the fixture; native receipt ACL proof
    // belongs to its own host suite, just like the injected bookmark writer.
    selfcheckCheckpointOptions: {
      directory: join(home, "selfcheck"), windowsAcl() {}, macAcl() {},
    },
    lifecycleLockOptions: { platform: "win32", machineLockRoot },
    dailyRefreshOptions: {
      recoverySchedulerOptions: memoryRecoveryScheduler(),
      platform: "win32",
      bridgeOptions: bridgeNativeHarness().options,
      existingSchedulerOwners: [],
      planDailyRefresh: async () => {
        planCalls += 1;
        if (planCalls > 1 && postUpdateReconciliationError) {
          if (corruptRecoveryReceiptBeforePostUpdateError) {
            writeFileSync(
              dailyRefreshUpdateTransactionPath(plan.identity, { home }),
              "{ malformed fixture recovery receipt\n",
            );
          }
          throw postUpdateReconciliationError;
        }
        return plan;
      },
      schedulerAdapter: adapter,
      schedulerOptions: { ...nativeOptions, home, machineLockRoot,
        nodePathExists: () => true, nodePathStat: () => ({ isFile: () => true }),
        nodePathAccess() {}, nodeRealpath: path => path,
        runnerPathUsable: () => true,
      },
      syncSourceExpectations: false,
    },
  };
  return {
    adapter,
    bookmarkWriter,
    events,
    finish,
    completions,
    machineLockRoot,
    options,
    plan,
    postUpdateReconciliationCalls: () => Math.max(0, planCalls - 1),
    state: () => state,
  };
}

const SAFE_PROVIDER_AUTHORIZATION_MESSAGE =
  "Reconnect the provider authorization, then retry the update.";
const SAFE_UNVERIFIED_PRODUCT_MESSAGE =
  "The underlying product error was not recognized. Review the recovery receipt, then retry the update.";

function providerAuthorizationError({ code = "provider_authorization_required" } = {}) {
  const privatePath = join("/Users", "fixture-owner", "private", "provider-record.json");
  const tokenLike = ["fixture", "token", "private", "segment"].join("_");
  const error = new Error(
    `provider response referenced ${privatePath}\nprovider detail carried ${tokenLike}`,
  );
  error.code = code;
  error.safe_recovery_message = "Fixture-provided recovery text must not render.";
  error.provider_payload = { detail: "private provider payload must not render" };
  error.cause = new Error("nested private cause must not render");
  error.stack = `ProductAuthorizationError: private stack must not render\n    at ${privatePath}:1:1`;
  return { error, privatePath, tokenLike };
}

function response(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function readyDocumentsReceipt(version, drainMode) {
  return {
    backend: "d1",
    version,
    vector_drain_mode: drainMode,
    rows: [],
    summary: {
      status: "informational",
      complete: false,
      exact_counts_available_from: "brain report",
    },
    vector_backlog: {
      pending: 0,
      pending_is_capped: false,
      pending_display: "0",
      upserts: 0,
      deletes: 0,
      submitted: 0,
      component_counts_exact: true,
      oldest_queued_at: null,
    },
    vector_readiness: {
      ready: true,
      reason: null,
      expected_vectors: 0,
      actual_vectors: 0,
      pending: 0,
      pending_is_capped: false,
      submitted: 0,
      submitted_counts_exact: true,
      oldest_queued_at: null,
    },
  };
}

function useRealPropagationDecisions(harness, { exhaustDrain = false } = {}) {
  let clock = 0;
  let delayedActiveHealth = false;
  let health503s = 0;
  let drainCalls = 0;
  harness.options.upgradeOptions.cmdHealth = async (manifestPath, options) => cmdHealth(manifestPath, {
    ...options,
    resolveKey: () => "fixture-admin-key-label",
    wait: async (milliseconds) => { clock += milliseconds; },
    request: async (url) => {
      const path = new URL(String(url)).pathname;
      const mode = options.expectDrainMode || "active";
      if (path === "/health") {
        if (mode === "active" && options.reachOnly === true && !delayedActiveHealth) {
          delayedActiveHealth = true;
          health503s += 1;
          return response({ error: "fixture paused generation", paused: true }, 503);
        }
        return response({
          ok: mode === "active",
          status: mode === "active" ? "ok" : "paused-for-upgrade",
          accepting_documents: mode === "active",
          version: PRODUCT_VERSION,
          vector_writer_protocol: "lease-v1",
          vector_drain_mode: mode,
        });
      }
      assert.equal(path, "/api/admin/brain/documents");
      return response(readyDocumentsReceipt(PRODUCT_VERSION, mode));
    },
  });
  harness.options.upgradeOptions.cmdDrain = async (manifestPath, options) => cmdDrain(manifestPath, {
    ...options,
    resolveBaseUrl: async () => "https://brain.example.invalid",
    resolveAdminKey: () => "fixture-admin-key-label",
    sleep: async (milliseconds) => { clock += milliseconds; },
    now: () => clock,
    maxDurationMs: 130_000,
    http: async () => {
      drainCalls += 1;
      if (exhaustDrain || drainCalls === 1) {
        return response({
          error: "brain corpus writes are paused for a verified upgrade or rollback",
          paused: true,
        }, 503);
      }
      return response({
        drained: 0,
        submitted: 0,
        waiting: 0,
        remaining: 0,
        vector_ready: true,
        expected_vectors: 0,
        actual_vectors: 0,
      });
    },
  });
  return {
    health503s: () => health503s,
    drainCalls: () => drainCalls,
    clock: () => clock,
  };
}

async function withFixture(run) {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), "daily-production-update-")));
  const manifestPath = join(directory, "brain.manifest.json");
  writeFileSync(manifestPath, `${JSON.stringify(manifestFixture(), null, 2)}\n`);
  try {
    return await run({ directory, manifestPath });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function macLegacySchedulerHarness(manifestPath, { definitionMatches }) {
  const harness = productionHarness(manifestPath);
  const uid = typeof process.getuid === "function" ? process.getuid() : 501;
  const nativeOptions = {
    platform: "darwin",
    nodePath: process.execPath,
    brainPath: fileURLToPath(new URL("../brain.mjs", import.meta.url)),
    runnerPath: fileURLToPath(new URL("../operations/daily-refresh-run.mjs", import.meta.url)),
  };
  harness.plan.platform = "darwin";
  harness.plan.identity = { id: "v1-0123456789abcdef", principal: `uid:${uid}` };
  harness.adapter.install(buildDailyRefreshDefinition(harness.plan, nativeOptions));
  harness.events.length = 0;

  const plistPath = join(dirname(manifestPath), definitionMatches ? "current-owned.plist" : "older-owned.plist");
  const serialized = definitionMatches
    ? "fixture current owned scheduler definition"
    : "fixture older owned scheduler definition";
  writeFileSync(plistPath, serialized, { mode: 0o600 });
  const counters = {
    captureDecisions: 0,
    filesystemAvailabilityChecks: 0,
    definitionCaptures: 0,
    pauses: 0,
    restores: 0,
    installs: 0,
  };
  let loaded = true;
  const snapshot = () => Object.freeze({
    exists: true,
    wasLoaded: loaded,
    path: plistPath,
    service: `gui/${uid}/com.brain-installer.fixture.drive-ingest`,
    serialized,
  });
  const driveScheduler = {
    statusDriveScheduler() {
      counters.captureDecisions += 1;
      assert.equal(readFileSync(plistPath, "utf8"), serialized);
      counters.filesystemAvailabilityChecks += 1;
      return {
        installed: true,
        loaded,
        running: false,
        definitionMatches,
        interpreterPresent: true,
        scheduleError: null,
        plistPath,
        service: snapshot().service,
      };
    },
    captureInstalledSchedulerDefinition(path) {
      counters.definitionCaptures += 1;
      assert.equal(path, manifestPath);
      assert.equal(readFileSync(plistPath, "utf8"), serialized);
      return snapshot();
    },
    pauseDriveScheduler(_path, options = {}) {
      counters.pauses += 1;
      if (options.authorizedSnapshot) assert.equal(options.authorizedSnapshot.serialized, serialized);
      const captured = snapshot();
      loaded = false;
      return captured;
    },
    restoreDriveScheduler(_path, prior) {
      counters.restores += 1;
      assert.equal(prior.serialized, serialized);
      loaded = prior.wasLoaded;
      return { verified: true, loaded };
    },
    installDriveScheduler() {
      counters.installs += 1;
      loaded = true;
      return { installed: true, loaded: true };
    },
  };
  harness.options.lifecycleLockOptions = { platform: "darwin", machineLockRoot: harness.machineLockRoot };
  harness.options.dailyRefreshOptions = {
    recoverySchedulerOptions: memoryRecoveryScheduler(),
    platform: "darwin",
    principal: harness.plan.identity.principal,
    localTimezone: "UTC",
    existingSchedulerOwners: [],
    planDailyRefresh: async () => harness.plan,
    schedulerAdapter: harness.adapter,
    schedulerOptions: { ...nativeOptions, home: dirname(manifestPath), machineLockRoot: harness.machineLockRoot },
    driveScheduler,
    legacySchedulerOptions: { uid },
    syncSourceExpectations: false,
  };
  return { counters, harness, serialized };
}

const SIMULATED_MAC_LOCK_SKIP = process.platform === "win32"
  && "macOS LaunchAgent capture with a simulated darwin lifecycle lock needs POSIX permission bits";

test("update captures an older identity-owned scheduler definition before pausing it", { skip: SIMULATED_MAC_LOCK_SKIP }, async () => {
  await withFixture(async ({ manifestPath }) => {
    const { counters, harness } = macLegacySchedulerHarness(manifestPath, { definitionMatches: false });
    let refusal = null;
    try {
      await cmdUpdate(manifestPath, harness.options);
    } catch (error) {
      refusal = error;
    }
    assert.ok(counters.captureDecisions > 0, "the real update path reached legacy capture");
    assert.ok(counters.filesystemAvailabilityChecks > 0,
      "the serialized older definition was available to the injected filesystem");
    if (refusal) {
      assert.match(refusal.message, /cannot be snapshotted safely before update/i);
      assert.equal(counters.pauses, 0, "current behavior refused before pausing local work");
      assert.equal(harness.events.filter((event) => event.startsWith("deploy:")).length, 0,
        "current behavior refused before remote mutation");
    }
    assert.ifError(refusal);
    assert.equal(counters.definitionCaptures, 1, "the installed definition supplied the update snapshot");
    assert.equal(counters.pauses, 1, "the captured definition was paused once");
    assert.equal(counters.installs, 1, "the verified update reconciled the captured scheduler once");
  });
});

test("update still captures and continues for a current owned scheduler definition", { skip: SIMULATED_MAC_LOCK_SKIP }, async () => {
  await withFixture(async ({ manifestPath }) => {
    const { counters, harness } = macLegacySchedulerHarness(manifestPath, { definitionMatches: true });
    await cmdUpdate(manifestPath, harness.options);
    assert.ok(counters.captureDecisions > 0, "the green neighbor reached legacy capture");
    assert.ok(counters.filesystemAvailabilityChecks > 0);
    assert.equal(counters.pauses, 1);
    assert.equal(counters.installs, 1);
    assert.ok(harness.events.some((event) => event === "deploy:paused"),
      "the current-definition control continued into the verified update");
  });
});

test("production update proves active propagation before convergence and schedule restore", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-05T16:00:00.000Z") });
  await withFixture(async ({ manifestPath }) => {
    const harness = productionHarness(manifestPath);
    harness.options.activateCurrentLaunchers = ({ platform, version }) => {
      assert.equal(platform, process.platform);
      assert.equal(version, PRODUCT_VERSION);
      assert.equal(harness.finish.length, 0);
      harness.events.push("activate-launchers");
    };
    harness.options.upgradeOptions.cmdTest = async (_path, options) => {
      harness.events.push("acceptance");
      assert.equal(harness.state().enabled, true, "advisory acceptance follows verified daily restoration");
      assert.equal(options.emptyCorpusVerified, true, "the real typed writer proof admits the empty fixture");
      assert.equal(options.versionReadbackAfterAcceptance, true);
      options.onOwnerAcceptance({
        passed: true,
        results: [
          { name: "health responds", status: "pass" },
          { name: "document boundary reading", status: "warn", detail: "below High confidence",
            diagnostic: { confidence_percent: 81 } },
        ],
        sources: [{ name: "gmail", kind: "gmail", state: "unscheduled" }],
      });
    };
    harness.options.readOwnerFreshness = async () => {
      assert.equal(harness.state().enabled, true, "owner freshness is read after schedule restoration");
      return [{ name: "gmail", kind: "gmail", state: "ok", last_good_run_at: "2026-12-05T15:00:00.000Z" }];
    };
    await cmdUpdate(manifestPath, harness.options);
    harness.bookmarkWriter.assertCalled();
    assert.equal(harness.bookmarkWriter.receipts.find(row => row.acceptance_diagnostics)
      ?.acceptance_diagnostics[0].diagnostic.confidence_percent, 81);
    const index = (event) => harness.events.indexOf(event);
    assert.ok(index("schedule:false") < index("deploy:paused"), "native pause precedes the deployment stages");
    assert.ok(index("deploy:active") < index("health:active-cutover"));
    assert.ok(index("health:active-cutover") < index("provider-reconcile"));
    assert.ok(index("provider-reconcile") < index("convergence"));
    assert.ok(index("convergence") < index("health:active-final"));
    assert.ok(index("health:active-final") < index("schedule:true"));
    assert.ok(index("health:active-final") < index("activate-launchers"), "verified remote runtime precedes launcher activation");
    assert.ok(index("activate-launchers") < index("schedule:true"), "current launchers are ready before daily restoration");
    assert.ok(index("schedule:true") < index("acceptance"), "advisory checks follow local completion");
    assert.equal(harness.state().enabled, true);
    assert.equal(harness.finish.length, 1, "the green production control renders one completion message");
    const rows = harness.finish[0].split("\n");
    assert.ok(rows.every(row => row.startsWith("✔ ")));
    assert.ok(rows.includes("✔ OK: Gmail is up to date."));
    assert.ok(rows.some(row => /^✔ Daily update on, scheduled for /.test(row)));
    assert.doesNotMatch(harness.finish[0], /warning|confidence|unscheduled/i);
  });
});

test("an update preserves the selected answer and gate models byte for byte", async () => {
  await withFixture(async ({ manifestPath }) => {
    const before = JSON.parse(readFileSync(manifestPath, "utf8"));
    before.retrieval = {
      answer_model: "claude-opus-5-5",
      gate_model: "claude-sonnet-5-5",
    };
    writeFileSync(manifestPath, `${JSON.stringify(before, null, 2)}\n`);
    const harness = productionHarness(manifestPath);
    await cmdUpdate(manifestPath, harness.options);
    const after = JSON.parse(readFileSync(manifestPath, "utf8"));
    assert.deepEqual(after.retrieval, before.retrieval);
    assert.equal(harness.events.filter((event) => event === "answer-key:names").length, 1,
      "the real update proved the selected Worker's key name before proceeding");
    assert.ok(harness.events.indexOf("answer-key:names") < harness.events.indexOf("deploy:paused"));
    assert.ok(harness.events.includes("deploy:active"),
      "the preservation assertion follows the real update deployment decision point");
  });
});

test("an unreadable answer-key inventory stops update before scheduler changes or deployment", async () => {
  await withFixture(async ({ manifestPath }) => {
    const before = JSON.parse(readFileSync(manifestPath, "utf8"));
    before.retrieval = { answer_model: "claude-opus-5-5", gate_model: "claude-sonnet-5-5" };
    writeFileSync(manifestPath, `${JSON.stringify(before, null, 2)}\n`);
    const harness = productionHarness(manifestPath);
    harness.options.answerKeyOptions.cf = async () => {
      harness.events.push("answer-key:names");
      throw new Error("fixture secret-name inventory unreadable");
    };
    await assert.rejects(cmdUpdate(manifestPath, harness.options), (error) => {
      assert.equal(error.message.split("\n")[0],
        "This update needs the Worker's Anthropic key, but its presence could not be checked. No Brain update was started.");
      return true;
    });
    assert.deepEqual(harness.events, ["answer-key:names"],
      "the key decision was reached before any scheduler change or deployment");
    assert.deepEqual(JSON.parse(readFileSync(manifestPath, "utf8")), before);
    assert.equal(harness.state().enabled, true);
    assert.equal(harness.finish.length, 0);
  });
});

test("a 0.4.8-era update does not opt the owner into an answer model", async () => {
  await withFixture(async ({ manifestPath }) => {
    const before = JSON.parse(readFileSync(manifestPath, "utf8"));
    before.brain.version = "0.4.8";
    delete before.retrieval;
    writeFileSync(manifestPath, `${JSON.stringify(before, null, 2)}\n`);
    const harness = productionHarness(manifestPath);
    await cmdUpdate(manifestPath, harness.options);
    const after = JSON.parse(readFileSync(manifestPath, "utf8"));
    assert.equal(Object.hasOwn(after, "retrieval"), false);
    assert.ok(harness.events.includes("provider-reconcile"),
      "the no-opt-in assertion follows the update's provider reconciliation decision point");
  });
});

test("production update replaces a daily task whose only drift is the old time limit", async () => {
  await withFixture(async ({ manifestPath }) => {
    const harness = productionHarness(manifestPath, { registeredDailyTimeLimit: "PT45M" });
    assert.equal(harness.state().definition.native_contract.execution_time_limit, "PT45M");
    await cmdUpdate(manifestPath, harness.options);
    assert.equal(harness.events.filter(event => event === "schedule:install").length, 1);
    assert.equal(harness.state().enabled, true);
    assert.equal(harness.state().definition.native_contract.execution_time_limit, "PT60M");
  });
});

test("production update pauses an identity-owned drifted definition before deployment and reconciles it after proof", async () => {
  await withFixture(async ({ manifestPath }) => {
    const harness = productionHarness(manifestPath, { registeredDefinitionDrift: true, legacyWindowsDefinition: true });
    assert.equal(harness.state().definition.contract_version, 4);
    await cmdUpdate(manifestPath, harness.options);
    const pause = harness.events.indexOf("schedule:false");
    const deploy = harness.events.indexOf("deploy:paused");
    const reconcile = harness.events.lastIndexOf("schedule:install");
    const finalHealth = harness.events.indexOf("health:active-final");
    assert.ok(pause >= 0 && pause < deploy,
      "the production update reached owned-drift pause before its first deployment mutation");
    assert.ok(reconcile > finalHealth,
      "the drifted definition was replaced only after active, query-ready, queue-zero proof");
    assert.equal(harness.state().enabled, true);
    const definition = harness.state().definition;
    assert.equal(definition.contract_version, 5);
    assert.equal(definition.native_contract.execution_time_limit, "PT60M");
    assert.deepEqual(definition.native_contract.logon_trigger, {
      user_id: harness.plan.identity.principal.slice(4), delay: "PT1M", enabled: true,
    });
    assert.equal(harness.state().definition.source_plan_hash, harness.plan.source_plan_hash,
      "the reconciled definition is the current manifest-derived control");
  });
});

test("production stage failure persists recovery and a healthy retry completes it", async () => {
  await withFixture(async ({ manifestPath }) => {
    let failedStage = "migration";
    const harness = productionHarness(manifestPath, { failStage: () => failedStage });
    await assert.rejects(() => cmdUpdate(manifestPath, harness.options), /fixture migration failure/);
    assert.equal(harness.state().enabled, false);
    assert.equal(harness.finish.length, 0, "a failed update never renders the success footer");
    const receipt = readDailyRefreshUpdateTransaction(harness.plan.identity, {
      home: dirname(manifestPath), manifestPath, machineLockRoot: harness.machineLockRoot,
    });
    assert.equal(receipt.phase, "recovery_required");
    assert.ok(harness.events.includes("migration"), "the mutation arm reached the production migration decision");
    assert.equal(harness.events.includes("deploy:active"), false);

    failedStage = null;
    await cmdUpdate(manifestPath, harness.options);
    assert.equal(harness.state().enabled, true, "the healthy retry is the green control");
    assert.equal(readDailyRefreshUpdateTransaction(harness.plan.identity, {
      home: dirname(manifestPath), manifestPath, machineLockRoot: harness.machineLockRoot,
    }), null);
    assert.equal(harness.finish.length, 1);
  });
});

test("production convergence failure occurs after active cutover and has a healthy control", async () => {
  await withFixture(async ({ manifestPath }) => {
    const mutation = productionHarness(manifestPath, { failStage: () => "convergence" });
    await assert.rejects(() => cmdUpdate(manifestPath, mutation.options), /fixture convergence failure/);
    const index = (event) => mutation.events.indexOf(event);
    assert.ok(index("deploy:active") < index("health:active-cutover"));
    assert.ok(index("health:active-cutover") < index("provider-reconcile"));
    assert.ok(index("provider-reconcile") < index("convergence"));
    assert.equal(mutation.events.includes("health:active-final"), false,
      "the failed convergence decision stops before final health");
    assert.equal(mutation.events.includes("schedule:true"), false);
    assert.equal(mutation.state().enabled, false);
    assert.equal(mutation.finish.length, 0);
    assert.ok(readDailyRefreshUpdateTransaction(mutation.plan.identity, {
      home: dirname(manifestPath), manifestPath, machineLockRoot: mutation.machineLockRoot,
    }), "the convergence refusal retained recovery");
  });

  await withFixture(async ({ manifestPath }) => {
    const control = productionHarness(manifestPath);
    await cmdUpdate(manifestPath, control.options);
    const index = (event) => control.events.indexOf(event);
    assert.ok(index("convergence") < index("health:active-final"),
      "the healthy control crossed convergence and final health");
    assert.ok(index("health:active-final") < index("schedule:true"));
    assert.equal(control.state().enabled, true);
    assert.equal(control.finish.length, 1);
  });
});

test("real rollback leaves daily imports paused, reports recovery, and a healthy update restores them", async () => {
  await withFixture(async ({ manifestPath }) => {
    let failedStage = "migration";
    const harness = productionHarness(manifestPath, { failStage: () => failedStage });
    await assert.rejects(() => cmdUpdate(manifestPath, harness.options), /fixture migration failure/);
    assert.equal(harness.state().enabled, false);

    const lines = [];
    const priorLog = console.log;
    console.log = (...values) => lines.push(values.map(String).join(" "));
    let rollback;
    try {
      rollback = await cmdRollback(manifestPath, "fixture-bookmark", {
        confirmed: true,
        // The owner goes back on the computer the update ran on, so this meets
        // the update's own recovery fence. Never the host's ProgramData directory.
        lifecycleLockOptions: { machineLockRoot: harness.machineLockRoot },
        resolveAccount: async () => ({ id: "1".repeat(32) }),
        cf: async (path) => path.endsWith("/info")
          ? { vectorCount: 0, processedUpToMutation: null } : { restored: true },
        cmdDeploy: async () => {},
        cmdHealth: async () => {},
        waitForVectorDrainQuiescence: async () => {},
        d1Query: async (_account, _database, sql) => {
          // Reviewed composed rollback needs the complete quiet-writer row before restore.
          if (/AS in_flight/iu.test(sql)) return { results: [{ schema_version: 65,
            owner: null, expires_at: null, in_flight: 0, pending: 0, ambiguous: 0,
            bootstrap_pending: 0, projection_status: "verified", mutation_id: null, submitted_at: null }] };
          if (/SELECT schema_version/iu.test(sql)) return { results: [{ schema_version: 48 }] };
          if (/SELECT vector_projection_status/iu.test(sql)) {
            return { results: [{
              status: "bootstrap_required",
              lease_owner: null,
              lease_expires_at: null,
              mutation_id: null,
              mutation_submitted_at: null,
              cursor: null,
              high_water: null,
              chunk_high_water: null,
              submitted_rows: 0,
              bootstrap_protocol: null,
              bootstrap_base_count: 0,
              bootstrap_batch_count: 0,
              tagged_rows: 0,
            }] };
          }
          return { results: [] };
        },
        dailyRefreshOptions: harness.options.dailyRefreshOptions,
      });
    } finally {
      console.log = priorLog;
    }
    assert.equal(rollback.daily_imports_recovery_required, true,
      "the real rollback result exposes the daily recovery decision");
    assert.ok(lines.some((line) => /Daily imports remain paused.*recovery/i.test(line)),
      "the rollback path visibly reports the retained daily recovery");
    assert.equal(harness.state().enabled, false);
    assert.ok(readDailyRefreshUpdateTransaction(harness.plan.identity, {
      home: dirname(manifestPath), manifestPath, machineLockRoot: harness.machineLockRoot,
    }), "rollback retained the update transaction instead of silently enabling imports");

    failedStage = null;
    harness.options.selfcheckReaders = {
      bank: async () => [], secrets: async () => [], sources: async () => [],
      claude: async () => ({ present: false }),
    };
    harness.options.selfcheckCheckpointOptions = {
      directory: join(dirname(manifestPath), "selfcheck"), windowsAcl() {}, macAcl() {},
    };
    await cmdUpdate(manifestPath, harness.options);
    assert.equal(harness.state().enabled, true, "the next healthy update is the restore control");
    const daily = harness.bookmarkWriter.receipts.at(-1).selfcheck.checks.find(check => check.category === "daily");
    assert.equal(daily.before.enabled, true, "the saved pre-pause schedule is the update baseline");
    assert.deepEqual(daily.before, daily.after);
    assert.equal(readDailyRefreshUpdateTransaction(harness.plan.identity, {
      home: dirname(manifestPath), manifestPath, machineLockRoot: harness.machineLockRoot,
    }), null);
  });
});

test("real health and drain propagation retries restore only after bounded success", async () => {
  await withFixture(async ({ manifestPath }) => {
    const control = productionHarness(manifestPath);
    const decisions = useRealPropagationDecisions(control);
    await cmdUpdate(manifestPath, control.options);
    assert.equal(decisions.health503s(), 1, "the control reached the real cmdHealth 503 retry");
    assert.equal(decisions.drainCalls(), 2, "the control reached the real cmdDrain paused-generation retry");
    assert.ok(decisions.clock() >= 10_000, "both bounded retry waits were observed by the injected clock");
    assert.equal(control.state().enabled, true);
    assert.equal(readDailyRefreshUpdateTransaction(control.plan.identity, {
      home: dirname(manifestPath), manifestPath, machineLockRoot: control.machineLockRoot,
    }), null);
  });

  await withFixture(async ({ manifestPath }) => {
    const mutation = productionHarness(manifestPath);
    const decisions = useRealPropagationDecisions(mutation, { exhaustDrain: true });
    await assert.rejects(() => cmdUpdate(manifestPath, mutation.options), /drain failed \(503\)/i);
    assert.equal(decisions.drainCalls(), 25, "the exhausted arm reached every bounded cmdDrain retry decision");
    assert.equal(mutation.state().enabled, false, "an exhausted propagation retry never restores daily imports");
    assert.equal(mutation.finish.length, 0, "the nonzero arm prints no success footer");
    assert.ok(readDailyRefreshUpdateTransaction(mutation.plan.identity, {
      home: dirname(manifestPath), manifestPath, machineLockRoot: mutation.machineLockRoot,
    }), "the exhausted arm retained recoverable daily state");
  });
});

for (const outcome of ["active after pause", "still paused", "other 503", "wrong interval", "authorization denied", "lost reply"]) {
  test(`update source expectation after native readback: ${outcome}`, async t => {
    const { createProductFixture } = await import("../worker/test/product-contract-fixture.mjs");
    const product = await createProductFixture();
    t.after(() => product.close());
    await withFixture(async ({ manifestPath }) => {
      const h = productionHarness(manifestPath);
      // Task registration never launches a daily process in this fixture.
      h.plan.sources[0].source_names = ["first", "second"];
      const calls = [], waits = [];
      Object.assign(h.options.dailyRefreshOptions, {
        syncSourceExpectations: true,
        resolveAdminKey: () => product.env.ADMIN_KEY,
        sleep: async ms => { waits.push(ms); },
      });
      t.mock.method(globalThis, "fetch", async (url, init) => {
        assert.equal(new URL(url).pathname, "/api/admin/brain/source-expectation");
        assert.ok(h.events.includes("health:active-final") && h.state().enabled);
        assert.deepEqual(bridgeTransaction(h, manifestPath).reconciliation,
          { daily_definition: "verified", source_expectations: "pending" });
        const request = JSON.parse(init.body);
        calls.push(request.source);
        if (request.source === "second") {
          if (outcome === "wrong interval") return response({ ...request, expected_refresh_seconds: null });
          if (outcome === "authorization denied") return response({}, 401);
          if (outcome === "other 503") return response({ paused: true, error: "unrelated" }, 503);
          product.env.VECTOR_DRAIN_MODE = outcome === "still paused" || (outcome === "active after pause" && calls.length === 2)
            ? "paused-for-upgrade" : "active";
        }
        const reply = await product.worker.fetch(new Request(url, init), product.env, {});
        if (request.source === "second" && outcome === "lost reply") {
          assert.equal(reply.status, 200);
          throw Object.assign(new Error("response lost after commit"), { code: "ECONNRESET" });
        }
        return reply;
      });
      if (outcome === "active after pause") {
        await cmdUpdate(manifestPath, h.options);
        assert.deepEqual(calls, ["first", "second", "second"]);
        assert.deepEqual(waits, [2_000]);
        assert.equal(h.events.filter(event => event === "deploy:active").length, 1);
        assert.equal(bridgeTransaction(h, manifestPath), null);
        assert.equal(h.finish.length, 1);
        assert.equal(product.first("SELECT expected_refresh_seconds AS seconds FROM sources WHERE name='second'").seconds, 86_400);
      } else {
        await assert.rejects(cmdUpdate(manifestPath, h.options), /daily_recovery_unverified/);
        const exhausted = outcome === "still paused";
        assert.deepEqual(calls, ["first", ...Array(exhausted ? 5 : 1).fill("second")]);
        assert.deepEqual(waits, exhausted ? [2_000, 4_000, 8_000, 16_000] : []);
        const pending = bridgeTransaction(h, manifestPath);
        assert.equal(pending.phase, "recovery_required");
        assert.deepEqual(pending.reconciliation, { daily_definition: "verified", source_expectations: "pending" });
        assert.equal(h.finish.length, 0);
      }
      assert.equal(product.rows("SELECT event FROM source_events WHERE event='schedule'").length,
        outcome === "active after pause" || outcome === "lost reply" ? 2 : 1, "never replay an accepted source");
    });
  });
}

test("production native restore failure rejects with visible daily recovery and remains recoverable", async () => {
  await withFixture(async ({ manifestPath }) => {
    const harness = productionHarness(manifestPath, { failRestore: true });
    await assert.rejects(cmdUpdate(manifestPath, harness.options), error => {
      assert.match(error.message, /daily imports remain paused or unverified/i);
      assert.match(error.message, /Daily recovery receipt:/);
      return true;
    });
    assert.equal(harness.state().enabled, false);
    assert.equal(harness.finish.length, 0, "incomplete update cannot print a success footer");
    assert.ok(harness.events.includes("schedule:true"), "the native restore decision was reached");
    assert.ok(readDailyRefreshUpdateTransaction(harness.plan.identity, {
      home: dirname(manifestPath), manifestPath, machineLockRoot: harness.machineLockRoot,
    }));
    assert.equal(JSON.parse(readFileSync(manifestPath, "utf8")).brain.version, PRODUCT_VERSION,
      "the schedule failure happened after the real upgrade stages committed");
  });
});

test("post-update daily recovery persists before rendering one bounded product cause", async () => {
  await withFixture(async ({ manifestPath }) => {
    const fixture = providerAuthorizationError();
    const harness = productionHarness(manifestPath, {
      postUpdateReconciliationError: fixture.error,
    });
    let caught = null;
    try {
      await cmdUpdate(manifestPath, harness.options);
    } catch (error) {
      caught = error;
    }

    let recoveryCatchDecisionCount = 0;
    if (/this update is incomplete: daily imports remain paused or unverified/i.test(caught?.message || "")) {
      recoveryCatchDecisionCount += 1;
    }
    const receipt = readDailyRefreshUpdateTransaction(harness.plan.identity, {
      home: dirname(manifestPath), manifestPath, machineLockRoot: harness.machineLockRoot,
    });
    let recoveryPersistenceCount = 0;
    if (receipt?.phase === "recovery_required") recoveryPersistenceCount += 1;

    assert.ok(recoveryCatchDecisionCount > 0, "the typed-error arm reached the recovery catch decision");
    assert.ok(recoveryPersistenceCount > 0, "the recovery catch durably persisted its decision");
    assert.equal(harness.postUpdateReconciliationCalls(), 1,
      "the typed-error arm reached post-update daily reconciliation exactly once");
    assert.equal(harness.finish.length, 0, "the incomplete update stopped before its success footer");
    assert.equal(harness.state().enabled, false, "the incomplete update did not restore daily execution");
    assert.match(caught.message, /Daily recovery receipt:/);
    assert.match(caught.message, /Keep that receipt and the recovery fence/);
    assert.match(caught.message, /Run brain update <manifest> again/);
    assert.equal(caught.message.includes(fixture.error.code), true,
      "the implemented recovery output retains the allowlisted typed product code");
    assert.doesNotMatch(caught.message, new RegExp(fixture.privatePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "u"));
    assert.doesNotMatch(caught.message, new RegExp(fixture.tokenLike, "u"));
    assert.doesNotMatch(caught.message,
      /Fixture-provided recovery text|private provider payload|nested private cause|private stack/u);
    assert.equal((caught.message.match(/Underlying product error:/gu) || []).length, 1,
      "the recovery output renders exactly one bounded underlying cause");
    const receiptIndex = caught.message.indexOf("Daily recovery receipt:");
    const productErrorIndex = caught.message.indexOf(
      `Underlying product error: provider_authorization_required: ${SAFE_PROVIDER_AUTHORIZATION_MESSAGE}`,
    );
    const retryIndex = caught.message.indexOf("Keep that receipt and the recovery fence.");
    assert.ok(receiptIndex >= 0 && receiptIndex < productErrorIndex && productErrorIndex < retryIndex,
      "the single bounded cause appears beside the receipt only after durable persistence and before retry guidance");
  });
});

test("post-update product errors retain the independent recovery journal without an owned daily job", async () => {
  await withFixture(async ({ manifestPath }) => {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    delete manifest.operations;
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    const fixture = providerAuthorizationError();
    const harness = productionHarness(manifestPath, {
      postUpdateReconciliationError: fixture.error,
      activeDailyTransaction: false,
    });

    await assert.rejects(() => cmdUpdate(manifestPath, harness.options), error => {
      assert.notEqual(error, fixture.error, "independent recovery produces a bounded report");
      assert.equal(error.cause, undefined, "private provider payload is not carried into the report");
      assert.ok(!error.message.includes(fixture.privatePath));
      assert.ok(!error.message.includes(fixture.tokenLike));
      assert.match(error.message, /Underlying product error: provider_authorization_required/u);
      return true;
    });
    assert.equal(harness.postUpdateReconciliationCalls(), 1,
      "the green neighbor reached the same post-update reconciliation decision");
    assert.equal(readDailyRefreshUpdateTransaction(harness.plan.identity, {
      home: dirname(manifestPath), manifestPath, machineLockRoot: harness.machineLockRoot,
    }).phase, "recovery_required", "the independent update recovery journal survives the failed reconciliation");
  });
});

test("post-update daily recovery maps every unknown product code to one generic bounded cause", async () => {
  await withFixture(async ({ manifestPath }) => {
    const fixture = providerAuthorizationError({ code: "fixture_unknown_product_code" });
    fixture.error.safe_recovery_message = "Unknown typed text is not an allowlisted recovery message.";
    const harness = productionHarness(manifestPath, {
      postUpdateReconciliationError: fixture.error,
    });

    let caught = null;
    try {
      await cmdUpdate(manifestPath, harness.options);
    } catch (error) {
      caught = error;
    }

    assert.equal(harness.postUpdateReconciliationCalls(), 1,
      "the unknown-code arm reached post-update daily reconciliation");
    assert.equal(readDailyRefreshUpdateTransaction(harness.plan.identity, {
      home: dirname(manifestPath), manifestPath, machineLockRoot: harness.machineLockRoot,
    })?.phase, "recovery_required", "the unknown-code decision was durably persisted");
    assert.equal((caught?.message.match(/Underlying product error:/gu) || []).length, 1);
    assert.ok(caught.message.includes(
      `Underlying product error: daily_recovery_unverified: ${SAFE_UNVERIFIED_PRODUCT_MESSAGE}`,
    ));
    assert.doesNotMatch(caught.message, /fixture_unknown_product_code|Unknown typed text/u,
      "unknown code and message text never become recovery output");
  });
});

test("post-update daily recovery emits no product cause when recovery persistence fails", async () => {
  await withFixture(async ({ manifestPath }) => {
    const fixture = providerAuthorizationError();
    const harness = productionHarness(manifestPath, {
      postUpdateReconciliationError: fixture.error,
      corruptRecoveryReceiptBeforePostUpdateError: true,
    });

    let caught = null;
    try {
      await cmdUpdate(manifestPath, harness.options);
    } catch (error) {
      caught = error;
    }

    assert.equal(harness.postUpdateReconciliationCalls(), 1,
      "the persistence-failure arm reached post-update daily reconciliation");
    assert.match(caught?.message || "", /daily reconciliation failed.*recovery authorization.*could not be persisted/iu,
      "the combined failure keeps both safe outcomes visible");
    assert.doesNotMatch(caught.message, /Underlying product error:|provider_authorization_required/u,
      "a cause line is impossible before durable recovery persistence");
    assert.doesNotMatch(caught.message, new RegExp(fixture.privatePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "u"));
    assert.doesNotMatch(caught.message, new RegExp(fixture.tokenLike, "u"));
    assert.doesNotMatch(caught.message, /private provider payload|nested private cause|private stack/u);
  });
});

test("unavailable native schedule inspection refuses before any remote update", async () => {
  await withFixture(async ({ manifestPath }) => {
    const harness = productionHarness(manifestPath);
    let inspectionCalls = 0;
    harness.adapter.read = () => {
      inspectionCalls += 1;
      const error = new Error("the Windows daily refresh task could not be inspected");
      error.code = "DAILY_REFRESH_INSPECTION_UNKNOWN";
      throw error;
    };
    await assert.rejects(cmdUpdate(manifestPath, harness.options), /Daily imports could not be inspected/);
    assert.equal(JSON.parse(readFileSync(manifestPath, "utf8")).brain.version, "0.4.7");
    assert.equal(inspectionCalls, 1, "the unknown-state arm reached native inspection");
    assert.equal(harness.events.includes("deploy:paused"), false);
    assert.equal(harness.events.includes("schedule:false"), false, "unknown native state was never mutated");
    assert.equal(harness.finish.length, 0);
  });
});


const BRIDGE_NAME = boundaryBridgeName("brain.example.invalid", "S-1-5-21-100-200-300-1001");
const BRIDGE_SID = "S-1-5-21-100-200-300-1001";
const BRIDGE_TIME = "2026-10-07T15:00:00.000Z";

function bridgeNativeHarness({ manifestPath = "C:\\Fixture\\brain.manifest.json", home = mkdtempSync(join(tmpdir(), "bridge-native-home-")), tasks = [], failDisable = false, ignoreDisable = false, onDisable = () => {}, onDelete = () => {}, failRestore = false, failDelete = false, fieldShape = false, explicitEnabled = false } = {}) {
  const calls = [];
  const rows = new Map(tasks.map((entry) => [entry.name || BRIDGE_NAME, {
    sid: BRIDGE_SID, enabled: true, action: `brain load '${manifestPath.replaceAll("'", "''")}' --only google_drive`, ...entry,
  }]));
  const options = {
    domain: "brain.example.invalid", manifestPath, home,
    environment: { SystemRoot: String.raw`C:\Windows`, PRIVATE_SENTINEL: "must-not-inherit" },
    now: () => new Date(BRIDGE_TIME),
    spawn: (command, args, child) => {
      assert.equal(child.env.PRIVATE_SENTINEL, undefined);
      assert.equal(child.env.PATH, undefined);
      calls.push({ command, args });
      if (command.endsWith("whoami.exe")) {
        assert.equal(command, String.raw`C:\Windows\System32\whoami.exe`);
        assert.deepEqual(args, ["/user", "/fo", "csv", "/nh"]);
        return { status: 0, stdout: `"fixture\\owner","${BRIDGE_SID}"\r\n` };
      }
      assert.equal(command, String.raw`C:\Windows\System32\schtasks.exe`);
      if (args.includes("/FO")) {
        return { status: 0, stdout: [...rows.keys(), String.raw`\Unrelated\Control`]
          .map((name) => `"${name}","N/A","Ready"`).join("\r\n") };
      }
      const name = args[args.indexOf("/TN") + 1];
      const row = rows.get(name);
      if (args[0] === "/Query") {
        if (!row) return { status: 1, stdout: "", stderr: "ERROR: The system cannot find the file specified." };
        let xml = `<Task><Principals><Principal id="Owner"><UserId>${row.sid}</UserId></Principal></Principals>${row.triggers || ""}<Settings>${!row.enabled || explicitEnabled ? `<Enabled>${row.enabled}</Enabled>` : ""}${row.extraSettings || ""}</Settings><Actions><Exec><Command>powershell.exe</Command><Arguments>-EncodedCommand ${Buffer.from(row.action, "utf16le").toString("base64")}</Arguments></Exec></Actions></Task>`;
        if (fieldShape) {
          xml = xml.replace("<Task>", `<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"><RegistrationInfo><URI>${name}</URI></RegistrationInfo>`)
            .replace("<Settings>", "<Settings><StartWhenAvailable>true</StartWhenAvailable>")
            .replaceAll("><", ">\r\n  <");
          return { status: 0, stdout: Buffer.from(`\ufeff<?xml version="1.0" encoding="UTF-16"?>\r\n${xml}`, "utf16le") };
        }
        return { status: 0, stdout: xml };
      }
      assert.ok(row, "mutation addresses an inventoried task");
      if (args[0] === "/Change") {
        if (args.includes("/DISABLE")) {
          onDisable();
          if (failDisable) return { status: 1 };
          if (!ignoreDisable) row.enabled = false;
        } else {
          if (failRestore) return { status: 1 };
          row.enabled = true;
        }
        return { status: 0 };
      }
      if (args[0] === "/Delete") {
        onDelete();
        if (failDelete) return { status: 1 };
        rows.delete(name); return { status: 0 };
      }
      assert.fail("unexpected native operation");
    },
  };
  return { calls, rows, options, mutations: () => calls.filter(({ args }) => ["/Change", "/Delete"].includes(args[0])) };
}

function attachBridge(harness, manifestPath, fixture = {}) {
  const native = bridgeNativeHarness({
    manifestPath, home: dirname(manifestPath),
    ...fixture,
    onDelete: () => {
      assert.equal(harness.state().enabled, true, "permanent task is enabled before bridge deletion");
      assert.ok(harness.events.includes("health:active-final"), "final health precedes bridge deletion");
      assert.ok(harness.events.includes(fixture.newPermanentTask ? "schedule:install" : "schedule:true"),
        "permanent schedule readback precedes deletion");
    },
    onDisable: () => {
      const receipt = readDailyRefreshUpdateTransaction(harness.plan.identity, {
        home: dirname(manifestPath), manifestPath, machineLockRoot: harness.machineLockRoot,
      });
      assert.ok(receipt.bridge_snapshots.some((entry) => entry.task_name === BRIDGE_NAME),
        "durable bridge intent exists before disable");
      harness.events.push("bridge:disable");
    },
  });
  harness.options.dailyRefreshOptions.bridgeOptions = native.options;
  return native;
}

function bridgeArchive(manifestPath) {
  const root = join(dirname(manifestPath), ".brain", "daily-update-transactions", "history");
  const names = readdirSync(root);
  assert.equal(names.length, 1);
  return JSON.parse(readFileSync(join(root, names[0]), "utf8"));
}

function captureWindowsUpdateOutput(t, harness) {
  const lines = [];
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, line => lines.push(String(line)));
  harness.options.platform = "win32";
  harness.options.reportUpdateFinish = message => { harness.finish.push(message); lines.push(message); };
  return () => lines.join("\n");
}

async function assertVerifiedDailyControl() {
  await withFixture(async ({ manifestPath }) => {
    const harness = productionHarness(manifestPath);
    harness.options.platform = "win32";
    const native = attachBridge(harness, manifestPath, { tasks: [{}] });
    await cmdUpdate(manifestPath, harness.options);
    assert.ok(harness.events.includes("schedule:true"), "the same harness reaches permanent daily readback");
    assert.equal(harness.state().enabled, true, "verified daily task is the green control");
    assert.equal(native.rows.size, 0, "verified permanent work permits bridge retirement");
    assert.doesNotMatch(harness.finish.join("\n"), /daily_imports_paused/u);
  });
}

test("Windows bridge is journaled, disabled before update, and deleted only after permanent readback", async () => {
  await withFixture(async ({ manifestPath }) => {
    const harness = productionHarness(manifestPath);
    const native = attachBridge(harness, manifestPath, { tasks: [{}] });
    await cmdUpdate(manifestPath, harness.options);
    assert.ok(harness.events.indexOf("bridge:disable") >= 0);
    assert.ok(harness.events.indexOf("bridge:disable") < harness.events.indexOf("deploy:paused"));
    assert.equal(native.rows.size, 0);
    assert.equal(native.mutations().filter(({ args }) => args[0] === "/Delete").length, 1);
    assert.equal(harness.state().enabled, true, "permanent task passed native readback");
    const receipt = bridgeArchive(manifestPath).bridge_snapshots[0];
    assert.match(receipt.definition_hash, /^sha256:[a-f0-9]{64}$/, "restart retains the exact immutable definition proof");
    assert.match(receipt.binding_hash, /^sha256:[a-f0-9]{64}$/);
    assert.equal(Object.hasOwn(receipt, "definition"), false, "raw task actions remain outside the durable journal");
    assert.equal(receipt.prior_enabled, true);
    assert.equal(receipt.recorded_at, BRIDGE_TIME);
    assert.equal(receipt.action_mentions_brain, true);
    assert.equal(receipt.action_mentions_load, true);
    assert.equal(receipt.state, "retired");
  });
});

test("Windows bridge stays disabled with owner guidance when permanent daily imports are off", async () => {
  await withFixture(async ({ manifestPath }) => {
    const harness = productionHarness(manifestPath);
    harness.plan.enabled = false;
    const native = attachBridge(harness, manifestPath, { tasks: [{}] });
    await cmdUpdate(manifestPath, harness.options);
    assert.ok(harness.events.includes("deploy:active"), "the off arm reached successful update");
    assert.ok(native.calls.some(({ args }) => args.includes("/DISABLE")));
    assert.equal(native.rows.get(BRIDGE_NAME).enabled, false);
    assert.equal(native.mutations().some(({ args }) => args[0] === "/Delete"), false);
    assert.equal(harness.finish[0].split("\n").filter(row => row.startsWith("Automatic refresh is not running")).length, 1);
    assert.equal(bridgeArchive(manifestPath).bridge_snapshots[0].state, "paused");
  });
});

test("update closing requires a runnable, observed native job before promising another run", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-05T16:00:00.000Z") });
  for (const mode of ["absent", "ready", "old-limit", "missing-runner"]) {
    await withFixture(async ({ manifestPath }) => {
      const harness = productionHarness(manifestPath, {
        activeDailyTransaction: mode !== "absent",
        registeredDailyTimeLimit: mode === "old-limit" ? "PT45M" : undefined,
      });
      if (mode === "old-limit") {
        assert.equal(harness.state().definition.native_contract.execution_time_limit, "PT45M");
      }
      if (mode === "absent") {
        const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
        delete manifest.operations.daily_refresh;
        writeFileSync(manifestPath, JSON.stringify(manifest));
      }
      harness.options.dailyRefreshOptions.schedulerOptions.runnerPathUsable = () => mode !== "missing-runner";
      harness.options.resolveUpdateAgentBaseUrl = async () => "https://brain.example.invalid";
      const sources = [{ name: "drive", kind: "drive", state: "indexing", expected_every_days: 1,
        coverage: { last_progress_at: "2026-12-05T15:00:00.000Z",
          confirmed_range: { through: "2026-12-03T00:00:00.000Z" } } }];
      harness.options.upgradeOptions.cmdTest = async (_path, { onOwnerAcceptance }) => {
        onOwnerAcceptance({ passed: true, results: [], sources });
      };
      harness.options.readOwnerFreshness = async () => sources;
      await cmdUpdate(manifestPath, harness.options);
      if (mode === "old-limit") {
        assert.equal(harness.state().definition.native_contract.execution_time_limit, "PT60M");
      }
      const closing = harness.finish.join("\n");
      const runnable = mode === "ready" || mode === "old-limit";
      assert.equal(/finish on its own/u.test(closing), runnable, mode);
      assert.equal(closing.split("\n").filter(row => row.startsWith("Automatic refresh is not running")).length,
        runnable ? 0 : 1, mode);
    });
  }
});

test("Windows pre-change refusal restores only the bridge tasks it disabled", async () => {
  await withFixture(async ({ manifestPath }) => {
    const harness = productionHarness(manifestPath, { failStage: () => "preflight" });
    const native = attachBridge(harness, manifestPath, { tasks: [{}] });
    await assert.rejects(() => cmdUpdate(manifestPath, harness.options), /fixture preflight refusal/);
    assert.ok(harness.events.includes("install-state-preflight"), "refusal reached the remote read preflight");
    assert.deepEqual(native.mutations().map(({ args }) => args.at(-1)), ["/DISABLE", "/ENABLE"]);
    assert.equal(native.rows.get(BRIDGE_NAME).enabled, true);
    const receipt = readDailyRefreshUpdateTransaction(harness.plan.identity, {
      home: dirname(manifestPath), manifestPath, machineLockRoot: harness.machineLockRoot,
    });
    assert.equal(receipt.bridge_snapshots[0].state, "restored");
    assert.equal(receipt.remote_mutation_may_have_started, false);
    assert.equal(harness.events.includes("deploy:paused"), false);
  });
});

for (const fault of ["failDisable", "ignoreDisable"]) {
  test(`Windows bridge ${fault} refuses update before deployment`, async () => {
    await withFixture(async ({ manifestPath }) => {
      const harness = productionHarness(manifestPath);
      const native = attachBridge(harness, manifestPath, { tasks: [{}], [fault]: true });
      await assert.rejects(() => cmdUpdate(manifestPath, harness.options), /Task Scheduler.*retry.*update/i);
      assert.ok(native.calls.some(({ args }) => args.includes("/DISABLE")), "refusal reached disable");
      assert.equal(harness.events.includes("deploy:paused"), false);
      assert.equal(native.rows.get(BRIDGE_NAME).enabled, true);
      assert.equal(native.mutations().some(({ args }) => args[0] === "/Delete"), false);
    });
  });
}

for (const fault of ["unreadable case variant", "inventory warning"]) {
  test(`Windows bridge ${fault} stops update before deployment`, async () => {
    const variant = BRIDGE_NAME.toUpperCase();
    for (const control of [false, true]) {
      await withFixture(async ({ manifestPath }) => {
        const harness = productionHarness(manifestPath);
        // Concurrent suites share this synthetic Brain identity on Windows.
        harness.options.withBrainLifecycleLockWait = async (_options, run) => run();
        const native = attachBridge(harness, manifestPath);
        const spawn = native.options.spawn;
        const inspections = [];
        native.options.spawn = (command, args, child) => {
          if (args.includes("/FO")) {
            inspections.push("inventory");
            const result = spawn(command, args, child);
            if (control) return result;
            if (fault === "inventory warning") return { ...result, stderr: "fixture warning" };
            return { ...result, stdout: `"${variant}","N/A","Ready"\r\n${result.stdout}` };
          }
          if (args.includes("/XML") && args.includes(variant)) {
            inspections.push(variant);
            return { status: 1, stdout: "", stderr: "ERROR: Access is denied." };
          }
          return spawn(command, args, child);
        };
        if (control) {
          await cmdUpdate(manifestPath, harness.options);
          assert.ok(harness.events.includes("deploy:active"));
          assert.ok(inspections.includes("inventory"));
        } else {
          await assert.rejects(() => cmdUpdate(manifestPath, harness.options),
            { supportCode: "SAFETY_REVIEW_REQUIRED" });
          assert.deepEqual(inspections, fault === "inventory warning" ? ["inventory"]
            : ["inventory", variant, "inventory"]);
          assert.equal(harness.events.some(event => event.startsWith("deploy:")), false);
        }
        assert.deepEqual(native.mutations(), []);
      });
    }
  });
}

test("Windows update pauses an enabled bridge listed under a case variant", async () => {
  await withFixture(async ({ manifestPath }) => {
    const harness = productionHarness(manifestPath);
    harness.options.withBrainLifecycleLockWait = async (_options, run) => run();
    const native = attachBridge(harness, manifestPath, { tasks: [{}] });
    const variant = BRIDGE_NAME.toUpperCase();
    const spawn = native.options.spawn;
    const queries = [];
    native.options.spawn = (command, args, child) => {
      if (args.includes("/XML")) queries.push(args[args.indexOf("/TN") + 1]);
      const result = spawn(command, args.map(arg => arg === variant ? BRIDGE_NAME : arg), child);
      return args.includes("/FO") ? { ...result, stdout: result.stdout.replace(BRIDGE_NAME, variant) } : result;
    };
    await cmdUpdate(manifestPath, harness.options);
    assert.ok(queries.includes(variant), "discovery read the listed definition");
    const pause = harness.events.indexOf("bridge:disable");
    assert.ok(pause >= 0 && pause < harness.events.indexOf("deploy:paused"));
    assert.equal(bridgeArchive(manifestPath).bridge_snapshots[0].state, "retired");
  });
});

test("Windows foreign-user and nonmatching tasks stay untouched; no-bridge control still updates", async () => {
  for (const tasks of [[{ sid: "S-1-5-21-100-200-300-1002" }, { name: String.raw`\Financial Brain\daily-refresh-other` }], []]) {
    await withFixture(async ({ manifestPath }) => {
      const harness = productionHarness(manifestPath);
      const native = attachBridge(harness, manifestPath, { tasks });
      await cmdUpdate(manifestPath, harness.options);
      assert.ok(native.calls.some(({ args }) => args.includes("/FO")), "inventory decision was reached");
      assert.equal(native.mutations().length, 0);
      assert.ok(harness.events.includes("deploy:active"), "the green control completed update");
      assert.equal(native.rows.size, tasks.length);
    });
  }
});


test("Windows older manifest without a permanent task restores the bridge before clearing recovery", async t => {
  await withFixture(async ({ manifestPath }) => {
    const manifest = manifestFixture();
    delete manifest.operations;
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const harness = productionHarness(manifestPath);
    const output = captureWindowsUpdateOutput(t, harness);
    let schedulerRows;
    harness.options.reportUpdateSchedulers = rows => { schedulerRows = rows; };
    harness.adapter.read = () => null;
    const native = attachBridge(harness, manifestPath, { tasks: [{}] });
    const restoreObservations = [];
    const spawn = native.options.spawn;
    native.options.spawn = (command, args, child) => {
      if (args.includes("/ENABLE")) {
        restoreObservations.push({
          receipt: readDailyRefreshUpdateTransaction(harness.plan.identity, {
            home: dirname(manifestPath), manifestPath, machineLockRoot: harness.machineLockRoot,
          }),
          finalHealth: harness.events.includes("health:active-final"),
          acceptance: harness.events.includes("acceptance"),
        });
      }
      return spawn(command, args, child);
    };
    await cmdUpdate(manifestPath, harness.options);
    assert.ok(harness.events.includes("deploy:active"));
    assert.equal(native.rows.get(BRIDGE_NAME).enabled, true, "bridge-only imports keep running");
    assert.deepEqual(native.mutations().map(({ args }) => args.at(-1)), ["/DISABLE", "/ENABLE"]);
    assert.equal(restoreObservations.length, 1, "the bridge restore decision was reached");
    const [{ receipt, finalHealth, acceptance }] = restoreObservations;
    assert.ok(receipt, "the bridge restore must precede transaction clear");
    assert.equal(receipt.bridge_snapshots[0].state, "paused");
    assert.equal(receipt.remote_mutation_may_have_started, true);
    assert.equal(finalHealth, true, "final health precedes bridge restore");
    assert.equal(acceptance, false, "advisory acceptance waits until the bridge is restored");
    assert.ok(harness.events.includes("acceptance"), "acceptance runs after successful restore");
    assert.equal(readDailyRefreshUpdateTransaction(harness.plan.identity, {
      home: dirname(manifestPath), manifestPath, machineLockRoot: harness.machineLockRoot,
    }), null, "completion removes the fence that would block a later daily on");
    assert.equal(bridgeArchive(manifestPath).bridge_snapshots[0].state, "restored");
    assert.match(output(), /Daily imports keep using the existing Windows task\./u);
    const bridgeRow = schedulerRows.find(row => row.kind === "daily-bridge");
    assert.equal(bridgeRow.state, "already current");
    assert.equal(bridgeRow.reason, "kept running until a permanent daily task is approved");
    assert.equal(Object.hasOwn(bridgeRow, "fix"), false);
    assert.doesNotMatch(output(), /Daily update needs attention|COULD NOT MOVE|old daily task is paused/u);
    assert.match(harness.finish[0], /^✔ Version /u);
  });
});

test("update self-check passes when the bridge-only schedule is restored", async t => {
  await withFixture(async ({ manifestPath }) => {
    const manifest = manifestFixture();
    delete manifest.operations;
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const harness = productionHarness(manifestPath);
    const output = captureWindowsUpdateOutput(t, harness);
    harness.adapter.read = () => null;
    const native = attachBridge(harness, manifestPath, { tasks: [{}] });
    harness.options.selfcheckReaders = {
      bank: () => [], secrets: () => [], sources: () => [], claude: () => ({ present: false }),
    };
    harness.options.selfcheckCheckpointOptions = {
      directory: join(dirname(manifestPath), "selfcheck"), windowsAcl() {}, macAcl() {},
    };
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("CREATE TABLE fixture_records (id INTEGER PRIMARY KEY, payload TEXT); INSERT INTO fixture_records VALUES (1, 'retained synthetic record')");
      const rows = () => db.prepare("SELECT id, payload FROM fixture_records").all();
      const before = rows();
      const query = harness.options.upgradeOptions.d1Query;
      harness.options.upgradeOptions.d1Query = async (...args) => {
        const result = await query(...args);
        if (args[2].startsWith("ALTER TABLE fixture_records")) db.exec(args[2]);
        return result;
      };
      await cmdUpdate(manifestPath, harness.options);
      assert.ok(db.prepare("PRAGMA table_info(fixture_records)").all().some(row => row.name === "migrated"));
      assert.deepEqual(rows(), before);
    } finally { db.close(); }
    assert.equal(native.rows.get(BRIDGE_NAME).enabled, true);
    assert.ok(harness.events.includes("health:active-final"));
    assert.match(harness.finish[0], /^✔ Version /u);
    assert.doesNotMatch(output(), /Daily update needs attention/u);
  });
});

test("Windows bridge-only daily imports survive two updates with exact final-state proof", async t => {
  await withFixture(async ({ manifestPath }) => {
    const manifest = manifestFixture();
    delete manifest.operations;
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const harness = productionHarness(manifestPath);
    const output = captureWindowsUpdateOutput(t, harness);
    harness.adapter.read = () => null;
    harness.options.selfcheckReaders = {
      bank: () => [], secrets: () => [], sources: () => [], claude: () => ({ present: false }),
    };
    harness.options.selfcheckCheckpointOptions = {
      directory: join(dirname(manifestPath), "selfcheck"), windowsAcl() {}, macAcl() {},
    };
    let proofs = 0;
    const proofsAtEnable = [];
    harness.options.dailyRefreshOptions.verifyFinalUpdateState = async () => {
      proofs++;
      return { active: true, query_ready: true, pending: 0 };
    };
    const native = attachBridge(harness, manifestPath, { tasks: [{}] });
    const spawn = native.options.spawn;
    native.options.spawn = (command, args, child) => {
      if (args.includes("/ENABLE")) {
        proofsAtEnable.push(proofs);
      }
      return spawn(command, args, child);
    };
    for (let run = 1; run <= 2; run++) {
      await cmdUpdate(manifestPath, harness.options);
      assert.equal(proofs, run, "each update reaches the final-state decision");
      assert.equal(proofsAtEnable.length, run, "each update restores its paused bridge");
      assert.equal(proofsAtEnable.at(-1), run, "exact final-state proof precedes each bridge restore");
      assert.equal(native.rows.get(BRIDGE_NAME).enabled, true);
      assert.equal(harness.finish.length, run);
      assert.match(harness.finish.at(-1), /^✔ Version /u);
      assert.equal(readDailyRefreshUpdateTransaction(harness.plan.identity, {
        home: dirname(manifestPath), manifestPath, machineLockRoot: harness.machineLockRoot,
      }), null);
    }
    assert.deepEqual(native.mutations().map(({ args }) => args.at(-1)), ["/DISABLE", "/ENABLE", "/DISABLE", "/ENABLE"]);
    assert.equal(harness.events.includes("schedule:install"), false, "no unapproved permanent task was installed");
    assert.doesNotMatch(output(), /Daily update needs attention|COULD NOT MOVE/u);
  });
});

test("Windows bridge-only restore waits for a verified remote update, with a healthy control", async () => {
  for (const verified of [false, true]) await withFixture(async ({ manifestPath }) => {
    const manifest = manifestFixture();
    delete manifest.operations;
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const harness = productionHarness(manifestPath);
    harness.adapter.read = () => null;
    const native = attachBridge(harness, manifestPath, { tasks: [{}] });
    let decisions = 0;
    harness.options.dailyRefreshOptions.verifyFinalUpdateState = async () => {
      decisions++;
      return { active: verified, query_ready: verified, pending: 0 };
    };
    let failure;
    try { await cmdUpdate(manifestPath, harness.options); } catch (error) { failure = error; }
    assert.equal(decisions, 1, "the exact final-state decision was reached");
    assert.ok(harness.events.includes("health:active-final"), "the remote final-state decision was reached");
    assert.equal(harness.events.includes("acceptance"), verified, "acceptance runs only after verified restoration");
    assert.equal(native.rows.get(BRIDGE_NAME).enabled, verified);
    assert.deepEqual(native.mutations().map(({ args }) => args.at(-1)), verified ? ["/DISABLE", "/ENABLE"] : ["/DISABLE"]);
    if (verified) {
      assert.equal(failure, undefined);
      assert.match(harness.finish[0], /^✔ Version /u);
    } else {
      assert.match(failure?.message || "", /did not prove the Brain active, query-ready, and queue zero/u);
      assert.equal(harness.finish.length, 0);
      assert.equal(readDailyRefreshUpdateTransaction(harness.plan.identity, {
        home: dirname(manifestPath), manifestPath, machineLockRoot: harness.machineLockRoot,
      }).bridge_snapshots[0].state, "paused");
    }
  });
});

test("Windows managed-off daily choice keeps the bridge disabled", async t => {
  await withFixture(async ({ manifestPath }) => {
    const manifest = manifestFixture();
    manifest.operations.daily_refresh.enabled = false;
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const harness = productionHarness(manifestPath);
    const output = captureWindowsUpdateOutput(t, harness);
    harness.adapter.read = () => null;
    let planReads = 0;
    harness.options.dailyRefreshOptions.planDailyRefresh = async () => {
      planReads++;
      return { ...harness.plan, enabled: false };
    };
    const native = attachBridge(harness, manifestPath, { tasks: [{}] });
    await cmdUpdate(manifestPath, harness.options);
    assert.ok(planReads >= 2, "the plan was read before and after the update");
    assert.ok(harness.events.includes("health:active-final"));
    assert.ok(harness.events.includes("acceptance"));
    assert.deepEqual(native.mutations().map(({ args }) => args.at(-1)), ["/DISABLE"]);
    assert.equal(native.rows.get(BRIDGE_NAME).enabled, false);
    assert.equal(bridgeArchive(manifestPath).bridge_snapshots[0].state, "paused");
    assert.doesNotMatch(output(), /Daily imports keep using the existing Windows task/u);
  });
});

test("update self-check reports a bridge-only schedule disabled after exact restore", async () => {
  await withFixture(async ({ manifestPath }) => {
    const manifest = manifestFixture();
    delete manifest.operations;
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const harness = productionHarness(manifestPath);
    harness.adapter.read = () => null;
    const native = attachBridge(harness, manifestPath, { tasks: [{}] });
    const spawn = native.options.spawn;
    let enabledReadbacks = 0;
    native.options.spawn = (command, args, child) => {
      const row = native.rows.get(BRIDGE_NAME);
      if (args.includes("/XML") && row.enabled && native.mutations().some(({ args }) => args.includes("/ENABLE"))) {
        if (++enabledReadbacks === 2) row.enabled = false;
      }
      return spawn(command, args, child);
    };
    harness.options.selfcheckReaders = {
      bank: () => [], secrets: () => [], sources: () => [], claude: () => ({ present: false }),
    };
    harness.options.selfcheckCheckpointOptions = {
      directory: join(dirname(manifestPath), "selfcheck"), windowsAcl() {}, macAcl() {},
    };
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("CREATE TABLE fixture_records (id INTEGER PRIMARY KEY, payload TEXT); INSERT INTO fixture_records VALUES (1, 'retained synthetic record')");
      const rows = () => db.prepare("SELECT id, payload FROM fixture_records").all();
      const before = rows();
      const query = harness.options.upgradeOptions.d1Query;
      harness.options.upgradeOptions.d1Query = async (...args) => {
        const result = await query(...args);
        if (args[2].startsWith("ALTER TABLE fixture_records")) db.exec(args[2]);
        return result;
      };
      const code = "UPDATE_SELFCHECK_DAILY_CHANGED";
      harness.options.recordSelfcheckIssue = input => recordSupportEvent(input, { root: dirname(manifestPath) });
      await cmdUpdate(manifestPath, harness.options);
      assert.match(harness.finish[0], /Daily update needs attention\. Say "Help with my Brain" in Claude\./u);
      assert.equal(harness.completions.at(-1).status, "attention");
      assert.equal(harness.completions.at(-1).updateComplete, true);
      assert.match(harness.completions.at(-1).message, /One check needs a review/u);
      assert.doesNotMatch(harness.completions.at(-1).message, /passed its checks/u);
      assert.ok(previewSupportJournal({ root: dirname(manifestPath) }).includes(code));
      assert.ok(db.prepare("PRAGMA table_info(fixture_records)").all().some(row => row.name === "migrated"));
      assert.deepEqual(rows(), before);
    } finally { db.close(); }
    assert.equal(enabledReadbacks, 2, "restore readback succeeds before the self-check sees the disabled row");
    assert.equal(native.rows.get(BRIDGE_NAME).enabled, false);
    assert.ok(harness.events.includes("health:active-final"));
    assert.equal(harness.finish.length, 1, "the completed runtime reports the observed schedule failure");
  });
});

test("update self-check retains the original inventory across an interrupted deployment", async () => {
  await withFixture(async ({ manifestPath }) => {
    let stopStage = "deploy:paused";
    let links = [{ ref: "fixture-original-link", ok: true }];
    let bankReads = 0;
    const harness = productionHarness(manifestPath, { failStage: () => stopStage });
    harness.options.selfcheckReaders = {
      bank: () => { bankReads++; return links; }, secrets: () => [], sources: () => [], claude: () => ({ present: false }),
    };
    harness.options.selfcheckCheckpointOptions = {
      directory: join(dirname(manifestPath), "selfcheck"), windowsAcl() {}, macAcl() {},
    };
    await assert.rejects(cmdUpdate(manifestPath, harness.options), /fixture paused deployment failure/);
    assert.ok(harness.events.includes("deploy:paused"));
    assert.equal(harness.events.includes("health:active-final"), false);
    assert.equal(bankReads, 1, "the interrupted update saved its baseline before deployment");
    stopStage = null;
    links = [{ ref: "fixture-other-link", ok: true }];
    await cmdUpdate(manifestPath, harness.options);
    assert.match(harness.finish[0], /Bank access needs attention/u);
    assert.match(harness.completions.at(-1).message, /One check needs a review/u);
    assert.equal(harness.completions.at(-1).updateComplete, true);
    assert.ok(harness.events.includes("health:active-final"));
    assert.equal(bankReads, 2, "the retry only observes after state");
    assert.equal(harness.finish.length, 1, "the changed inventory remains visible on completed runtime");
    links = [{ ref: "fixture-original-link", ok: true }];
    await cmdUpdate(manifestPath, harness.options);
    assert.equal(bankReads, 3, "recovery only observes after state");
    assert.match(harness.finish[0], /^✔ Version /u);
  });
});

test("update self-check permits only equivalent Windows bridge retirement", async t => {
  const cases = [
    ["time", { time: "09:30:00" }],
    ["nonzero fractional trigger", { time: "09:00:00.125" }],
    ["interval", { interval: 2 }],
    ["future activation", { date: "2099-10-07" }],
    ["trigger disabled", { trigger: false }],
    ["source coverage", { selector: "microsoft365" }],
    ["unknown trigger", { omit: true }],
  ];
  const run = (patch, changed) => withFixture(async ({ manifestPath }) => {
    const harness = productionHarness(manifestPath, { activeDailyTransaction: false });
    const { date = "2000-10-07", time = "09:00:00", interval = 1, trigger = true, selector = "google_drive", omit = false } = patch;
    const native = attachBridge(harness, manifestPath, { newPermanentTask: true, tasks: [{
      action: `brain load '${manifestPath.replaceAll("'", "''")}' --only ${selector}`,
      triggers: omit ? "" : `<Triggers><CalendarTrigger><StartBoundary>${date}T${time}</StartBoundary><Enabled>${trigger}</Enabled><ScheduleByDay><DaysInterval>${interval}</DaysInterval></ScheduleByDay></CalendarTrigger></Triggers>`,
    }] });
    harness.options.selfcheckReaders = {
      bank: () => [], secrets: () => [], sources: () => [], claude: () => ({ present: false }),
    };
    harness.options.selfcheckCheckpointOptions = {
      directory: join(dirname(manifestPath), "selfcheck"), windowsAcl() {}, macAcl() {},
    };
    if (changed) {
      await cmdUpdate(manifestPath, harness.options);
      assert.equal(native.rows.get(BRIDGE_NAME)?.enabled, false);
      assert.match(harness.finish[0], /Daily update needs attention/u);
      assert.match(harness.completions.at(-1).message, /One check needs a review/u);
      assert.equal(harness.completions.at(-1).updateComplete, true);
      assert.doesNotMatch(harness.completions.at(-1).message, /passed its checks/u);
    } else {
      await cmdUpdate(manifestPath, harness.options);
      assert.equal(native.rows.has(BRIDGE_NAME), false);
      assert.match(harness.finish[0], /^✔ Version /u);
    }
    assert.ok(harness.events.includes("health:active-final"));
    assert.ok(harness.events.includes("schedule:install"), "permanent task verification reached");
    assert.equal(harness.state().enabled, true);
  });
  let seed = 0xf06d1117;
  while (cases.length) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const [[label, patch]] = cases.splice(seed % cases.length, 1);
    await t.test(label, async () => {
      await run({ time: "09:00:00.000" }, false);
      await run(patch, true);
    });
  }
});

test("Windows pre-disabled bridge is never enabled or deleted, with an enabled control", async () => {
  for (const enabled of [false, true]) {
    await withFixture(async ({ manifestPath }) => {
      const harness = productionHarness(manifestPath);
      const native = attachBridge(harness, manifestPath, { tasks: [{ enabled }] });
      await cmdUpdate(manifestPath, harness.options);
      assert.ok(native.calls.some(({ args }) => args.includes("/XML")), "ownership decision reached");
      assert.ok(harness.events.includes("deploy:active"));
      if (enabled) {
        assert.equal(native.rows.has(BRIDGE_NAME), false, "enabled control is replaced");
        assert.equal(native.mutations().length, 2);
      } else {
        assert.equal(native.rows.get(BRIDGE_NAME).enabled, false);
        assert.equal(native.mutations().length, 0);
        assert.equal(bridgeArchive(manifestPath).bridge_snapshots[0].state, "observed");
      }
    });
  }
});

test("Windows pre-change refusal retries from durable restored bridge receipts", async () => {
  await withFixture(async ({ manifestPath }) => {
    let fail = true;
    const harness = productionHarness(manifestPath, { failStage: () => fail ? "preflight" : null });
    const native = attachBridge(harness, manifestPath, { tasks: [{}] });
    await assert.rejects(() => cmdUpdate(manifestPath, harness.options), /fixture preflight refusal/);
    assert.ok(harness.events.includes("install-state-preflight"));
    assert.equal(native.rows.get(BRIDGE_NAME).enabled, true);
    fail = false;
    await cmdUpdate(manifestPath, harness.options);
    assert.equal(native.rows.has(BRIDGE_NAME), false, "healthy retry is the restore control");
    assert.match(harness.finish.at(-1), /^✔ Daily update on, scheduled for 9:00 AM$/mu,
      "the owner sees the verified replacement schedule");
    assert.deepEqual(native.mutations().map(({ args }) => args.at(-1)), ["/DISABLE", "/ENABLE", "/DISABLE", BRIDGE_NAME]);
    assert.equal(bridgeArchive(manifestPath).bridge_snapshots[0].state, "retired");
  });
});

test("Windows pre-change restore failure remains journaled and never claims a successful update", async () => {
  await withFixture(async ({ manifestPath }) => {
    const harness = productionHarness(manifestPath, { failStage: () => "preflight" });
    const native = attachBridge(harness, manifestPath, { tasks: [{}], failRestore: true });
    await assert.rejects(() => cmdUpdate(manifestPath, harness.options), /Restore the old daily task in Task Scheduler/);
    assert.ok(native.calls.some(({ args }) => args.includes("/ENABLE")), "restore decision reached native mutation");
    assert.equal(harness.finish.length, 0);
    assert.equal(native.rows.get(BRIDGE_NAME).enabled, false);
    const receipt = readDailyRefreshUpdateTransaction(harness.plan.identity, {
      home: dirname(manifestPath), manifestPath, machineLockRoot: harness.machineLockRoot,
    });
    assert.equal(receipt.bridge_snapshots[0].state, "paused");
  });
});

test("Windows deletion failure keeps bridge disabled and recovers on the next verified update", async () => {
  await withFixture(async ({ manifestPath }) => {
    const harness = productionHarness(manifestPath);
    const native = attachBridge(harness, manifestPath, { tasks: [{}], failDelete: true });
    await assert.rejects(cmdUpdate(manifestPath, harness.options), /daily.*recovery|recovery.*daily/i);
    assert.ok(native.calls.some(({ args }) => args[0] === "/Delete"), "retirement decision reached native mutation");
    assert.equal(native.rows.get(BRIDGE_NAME).enabled, false);
    assert.equal(harness.finish.length, 0);
    const healthy = attachBridge(harness, manifestPath, { tasks: [{ enabled: false }] });
    await cmdUpdate(manifestPath, harness.options);
    assert.equal(healthy.rows.size, 0, "retry retires only the recorded bridge");
    assert.equal(bridgeArchive(manifestPath).bridge_snapshots[0].state, "retired");
  });
});

test("Windows bridge inventory failure is a refusal before deployment with no task mutations", async () => {
  await withFixture(async ({ manifestPath }) => {
    const harness = productionHarness(manifestPath);
    const native = attachBridge(harness, manifestPath, { tasks: [{}] });
    const run = native.options.spawn;
    let inventories = 0;
    native.options.spawn = (command, args, child) => {
      if (args.includes("/FO")) { inventories += 1; return { status: 1 }; }
      return run(command, args, child);
    };
    await assert.rejects(() => cmdUpdate(manifestPath, harness.options), /Task Scheduler.*retry.*update/);
    assert.equal(inventories, 1);
    assert.equal(harness.events.includes("deploy:paused"), false);
    assert.equal(native.mutations().length, 0);
  });
});

test("Windows bridge replacement after update is never deleted or re-enabled", async () => {
  await assertVerifiedDailyControl();
  await withFixture(async ({ manifestPath }) => {
    const harness = productionHarness(manifestPath);
    const native = attachBridge(harness, manifestPath, { tasks: [{}] });
    const restore = harness.adapter.setEnabled;
    let replacements = 0;
    harness.adapter.setEnabled = (identity, enabled) => {
      restore(identity, enabled);
      if (enabled) {
        replacements += 1;
        native.rows.get(BRIDGE_NAME).action = "replacement fixture action";
      }
    };
    await assert.rejects(cmdUpdate(manifestPath, harness.options), /daily.*recovery|recovery.*daily/i);
    assert.equal(replacements, 1, "the replacement reached the retirement boundary");
    assert.equal(native.rows.get(BRIDGE_NAME).action, "replacement fixture action");
    assert.deepEqual(native.mutations().map(({ args }) => args.at(-1)), ["/DISABLE"]);
    assert.equal(harness.finish.length, 0);
  });
});

test("Windows permanent pause failure restores only this Brain's bridge", async () => {
  await withFixture(async ({ manifestPath }) => {
    const harness = productionHarness(manifestPath);
    const other = boundaryBridgeName("other.example.invalid");
    const native = attachBridge(harness, manifestPath, { tasks: [{}, { name: other, action: "other fixture runner" }] });
    let refused = 0;
    harness.adapter.setEnabled = () => { refused += 1; throw new Error("fixture permanent pause failure"); };
    await assert.rejects(() => cmdUpdate(manifestPath, harness.options), /fixture permanent pause failure/);
    assert.equal(refused, 1, "permanent pause reached its failure decision");
    assert.deepEqual(native.mutations().map(({ args }) => args.at(-1)), ["/DISABLE", "/ENABLE"]);
    assert.ok(native.mutations().every(({ args }) => args[args.indexOf("/TN") + 1] === BRIDGE_NAME));
    assert.ok([...native.rows.values()].every((row) => row.enabled));
    assert.equal(harness.events.includes("deploy:paused"), false);
  });
});

test("Windows bridge paused by another actor before our disable decision is never adopted for deletion", async () => {
  await withFixture(async ({ manifestPath }) => {
    const harness = productionHarness(manifestPath);
    const native = attachBridge(harness, manifestPath, { tasks: [{}] });
    const run = native.options.spawn;
    let queries = 0;
    native.options.spawn = (command, args, child) => {
      if (args.includes("/XML") && ++queries === 2) native.rows.get(BRIDGE_NAME).enabled = false;
      return run(command, args, child);
    };
    await cmdUpdate(manifestPath, harness.options);
    assert.ok(queries >= 2, "the concurrent pause reached our final ownership read");
    assert.equal(native.mutations().length, 0, "update must not delete a task it did not disable");
    assert.equal(native.rows.get(BRIDGE_NAME).enabled, false);
    assert.ok(harness.events.includes("deploy:active"), "the already-disabled control permits update");
  });
});

test("Windows foreign principal needs no bridge execution schema, while an owned task needs readable enabled state", async () => {
  for (const owned of [false, true]) {
    await withFixture(async ({ manifestPath }) => {
      const harness = productionHarness(manifestPath);
      const native = attachBridge(harness, manifestPath, {
        tasks: [{ sid: owned ? BRIDGE_SID : "S-1-5-21-100-200-300-1002" }],
      });
      const run = native.options.spawn;
      let observations = 0;
      native.options.spawn = (command, args, child) => {
        const result = run(command, args, child);
        if (args.includes("/XML")) {
          observations += 1;
          return { ...result, stdout: result.stdout.replace(/<Settings>[\s\S]*?<\/Settings>/u, "") };
        }
        return result;
      };
      if (owned) {
        await assert.rejects(() => cmdUpdate(manifestPath, harness.options), /Task Scheduler.*retry.*update/);
        assert.equal(harness.events.includes("deploy:paused"), false);
      } else {
        await cmdUpdate(manifestPath, harness.options);
        assert.ok(harness.events.includes("deploy:active"), "foreign-task control still updates");
      }
      assert.equal(observations, 1, "both arms reached principal and state inspection");
      assert.equal(native.mutations().length, 0);
    });
  }
});

function boundaryBridgeName(domain, sid=BRIDGE_SID) {
  const fields=['daily-refresh-v1',domain,sid];
  const payload=fields.map(value=>`${Buffer.byteLength(value,'utf8')}:${value},`).join('');
  return String.raw`\Financial Brain\daily-refresh-`+boundaryHash('sha256').update(payload,'utf8').digest('hex').slice(0,16);
}
for (const arm of ['own-control','two-brains','unbound','rollback-two-brains']) {
  test(`BOUNDARY bridge ${arm}`,async()=>withFixture(async({manifestPath})=>{
    const owner=boundaryBridgeName('brain.example.invalid');
    const other=boundaryBridgeName('other.example.invalid');
    const unbound=String.raw`\Financial Brain\daily-refresh-0000000000000000`;
    const fail=arm==='rollback-two-brains';
    const harness=productionHarness(manifestPath,{failStage:()=>fail?'migration':null});
    const tasks=[{name:owner}];
    if (arm.includes('two-brains'))tasks.push({name:other,action:'brain load other-fixture.json'});
    if (arm==='unbound')tasks.push({name:unbound,action:'unrelated fixture runner'});
    const native=bridgeNativeHarness({manifestPath,tasks});
    harness.options.dailyRefreshOptions.bridgeOptions=native.options;
    if(fail) await assert.rejects(()=>cmdUpdate(manifestPath,harness.options),/fixture migration failure/);
    else await cmdUpdate(manifestPath,harness.options);
    assert.ok(native.calls.some(({args})=>args.includes('/FO')),'native inventory decision reached');
    assert.ok(harness.events.includes('migration'),'the real update reached migration');
    const mutations=native.mutations().map(({args})=>({verb:args[0],name:args[args.indexOf('/TN')+1],enabled:args.at(-1)}));
    assert.ok(mutations.some(entry=>entry.name===owner),'own bridge green control reached native mutation');
    console.log(JSON.stringify({probe:arm,ownMutations:mutations.filter(m=>m.name===owner).length,otherMutations:mutations.filter(m=>m.name!==owner).length,remaining:native.rows.size}));
    if(fail) {
      assert.equal(native.rows.get(owner).enabled,false,'own bridge stays paused after migration failure');
      assert.deepEqual(mutations.filter(m=>m.name===owner).map(m=>m.enabled),['/DISABLE']);
    } else assert.equal(native.rows.has(owner),false,'own bridge retired after verified replacement');
    assert.equal(mutations.filter(m=>m.name!==owner).length,0,'another Brain or an unbound task must never be disabled, enabled, or deleted');
    for(const task of tasks.slice(1))assert.equal(native.rows.get(task.name)?.enabled,true);
  }));
}
test('BOUNDARY bridge changed task after restart must not inherit rollback authority',()=>{
  const native=bridgeNativeHarness({tasks:[{}]});
  const first=boundaryGuard(native.options);
  const receipts=first.capture(first.inventory());
  let writes=0;
  first.pause(receipts,()=>writes++);
  assert.equal(native.rows.get(BRIDGE_NAME).enabled,false);
  assert.ok(writes>=2 && native.mutations().length===1,'original disable and durable decision reached');
  native.rows.get(BRIDGE_NAME).action='unrelated replacement runner';
  const resumed=boundaryGuard(native.options);
  const before=native.mutations().length;
  let refused=false;
  try {
    const hydrated=resumed.capture(resumed.inventory(),JSON.parse(JSON.stringify(receipts)));
    resumed.restore(hydrated,()=>writes++);
  }catch{refused=true;}
  console.log(JSON.stringify({probe:'replacement-after-restart',restoreRefused:refused,newMutations:native.mutations().length-before}));
  assert.equal(refused,true,'changed recovery definition requires explicit repair');
  assert.equal(native.mutations().length,before,'a changed task must not be enabled using the previous definition receipt');
});

for (const arm of ["unchanged", "action", "trigger", "missing-proof", "other-brain"]) {
  for (const recovery of ["restore", "retire"]) {
    test(`bridge restart ${recovery}: ${arm}`, () => {
      const native = bridgeNativeHarness({ tasks: [{}] });
      const run = native.options.spawn;
      let triggerEnabled = true;
      let reads = 0;
      native.options.spawn = (command, args, child) => {
        const result = run(command, args, child);
        if (args.includes("/XML")) {
          reads += 1;
          result.stdout = result.stdout.replace("<Principals>", `<Triggers><CalendarTrigger><Enabled>${triggerEnabled}</Enabled></CalendarTrigger></Triggers><Principals>`);
          result.stdout = result.stdout.replace("</Settings>", "<Hidden>false</Hidden></Settings>");
        }
        return result;
      };
      const first = boundaryGuard(native.options);
      const receipts = first.capture(first.inventory());
      let persisted;
      first.pause(receipts, () => { persisted = JSON.parse(JSON.stringify(receipts)); });
      assert.equal(native.mutations().length, 1, "original verified disable reached");
      assert.equal(native.rows.get(BRIDGE_NAME).enabled, false);
      assert.equal(JSON.stringify(persisted).includes(native.rows.get(BRIDGE_NAME).action), false);
      if (arm === "action") native.rows.get(BRIDGE_NAME).action += " --changed";
      if (arm === "trigger") triggerEnabled = false;
      if (arm === "missing-proof") delete persisted[0].definition_hash;
      const resumed = boundaryGuard({ ...native.options, ...(arm === "other-brain" ? { domain: "other.example.invalid" } : {}) });
      const beforeReads = reads;
      const recover = () => {
        const hydrated = resumed.capture(resumed.inventory(), persisted);
        resumed[recovery](hydrated, () => {});
      };
      if (arm === "unchanged") {
        recover();
        assert.equal(native.mutations().length, 2, "unchanged restart green control mutates once");
        assert.equal(native.rows.has(BRIDGE_NAME), recovery !== "retire");
        if (recovery === "restore") assert.equal(native.rows.get(BRIDGE_NAME).enabled, true);
      } else {
        assert.throws(recover, /Task Scheduler/);
        assert.equal(native.mutations().length, 1, "no new mutation from stale or missing proof");
        assert.equal(native.rows.get(BRIDGE_NAME).enabled, false);
      }
      assert.ok(reads > beforeReads, "restarted native inventory decision reached");
    });
  }
}

for (const arm of ["wrong-manifest", "unrelated", "comment", "extra-command", "noncanonical-domain"]) {
  test(`bridge unbound target refuses before update: ${arm}`, async () => withFixture(async ({ manifestPath }) => {
    const harness = productionHarness(manifestPath);
    const native = attachBridge(harness, manifestPath, { tasks: [{}] });
    const row = native.rows.get(BRIDGE_NAME);
    if (arm === "wrong-manifest") row.action = "brain load 'C:\\Other\\brain.manifest.json' --only google_drive";
    if (arm === "unrelated") row.action = "unrelated runner";
    if (arm === "comment") row.action = `# ${row.action}`;
    if (arm === "extra-command") row.action += "; unrelated runner";
    if (arm === "noncanonical-domain") {
      const manifest = manifestFixture();
      manifest.brain.domain = "HTTPS://BRAIN.EXAMPLE.INVALID/";
      writeFileSync(manifestPath, JSON.stringify(manifest));
    }
    await assert.rejects(() => cmdUpdate(manifestPath, harness.options), /Task Scheduler/);
    assert.ok(native.calls.some(({ args }) => args.includes("/FO")), "native inventory decision reached");
    assert.equal(native.mutations().length, 0);
    assert.equal(harness.events.includes("deploy:paused"), false);
    assert.equal(row.enabled, true);
  }));
}

test("bridge fingerprint excludes only the task enabled field when the trigger has identical contents", () => {
  const native = bridgeNativeHarness({ tasks: [{}] });
  const run = native.options.spawn;
  native.options.spawn = (command, args, child) => {
    const result = run(command, args, child);
    if (args.includes("/XML")) result.stdout = result.stdout.replace("<Principals>",
      "<Triggers><CalendarTrigger><Enabled>true</Enabled></CalendarTrigger></Triggers><Principals>");
    return result;
  };
  const guard = boundaryGuard(native.options);
  const receipts = guard.capture(guard.inventory());
  const original = receipts[0].definition_hash;
  let writes = 0;
  guard.pause(receipts, () => { writes += 1; });
  assert.ok(writes >= 2);
  assert.equal(native.mutations().length, 1);
  assert.equal(native.rows.get(BRIDGE_NAME).enabled, false);
  assert.equal(receipts[0].definition_hash, original);
  guard.restore(receipts, () => { writes += 1; });
  assert.equal(native.rows.get(BRIDGE_NAME).enabled, true);
});

for (const arm of ["exact-control", "directory-alias", "different-file", "missing-file"]) {
  test(`bridge manifest file identity: ${arm}`, async () => withFixture(async ({ directory, manifestPath }) => {
    const aliasDirectory = join(directory, "manifest-alias");
    symlinkSync(realpathSync.native(directory), aliasDirectory, process.platform === "win32" ? "junction" : "dir");
    const otherDirectory = join(directory, "other");
    mkdirSync(otherDirectory);
    const otherManifest = join(otherDirectory, "brain.manifest.json");
    writeFileSync(otherManifest, readFileSync(manifestPath));
    const taskPath = arm === "directory-alias" ? join(aliasDirectory, "brain.manifest.json")
      : arm === "different-file" ? otherManifest
        : arm === "missing-file" ? join(directory, "missing", "brain.manifest.json") : realpathSync.native(manifestPath);
    if (arm === "directory-alias") {
      assert.notEqual(taskPath, realpathSync.native(manifestPath), "fixture exercises a different directory spelling");
      assert.equal(realpathSync.native(taskPath), realpathSync.native(manifestPath));
    }
    const harness = productionHarness(manifestPath);
    const native = attachBridge(harness, manifestPath, {
      tasks: [{ action: `brain load '${taskPath.replaceAll("'", "''")}' --only google_drive` }],
    });
    if (["exact-control", "directory-alias"].includes(arm)) {
      await cmdUpdate(manifestPath, harness.options);
      assert.ok(harness.events.includes("migration"), "bound task permits the real update");
      assert.deepEqual(native.mutations().map(({ args }) => args[0]), ["/Change", "/Delete"]);
      assert.equal(native.rows.size, 0, "verified permanent task replaces the bridge");
    } else {
      await assert.rejects(() => cmdUpdate(manifestPath, harness.options), /Task Scheduler/);
      assert.equal(native.mutations().length, 0);
      assert.equal(native.rows.get(BRIDGE_NAME).enabled, true);
      assert.equal(harness.events.includes("deploy:paused"), false);
    }
    assert.ok(native.calls.some(({ args }) => args.includes("/XML")), "binding decision read the native action");
  }));
}

for (const arm of ["same-file", "different-file"]) {
  test(`bridge differently named manifest alias: ${arm}`, async () => withFixture(async ({ directory, manifestPath }) => {
    const targetDirectory = arm === "same-file" ? directory : join(directory, "other");
    if (arm === "different-file") {
      mkdirSync(targetDirectory);
      writeFileSync(join(targetDirectory, "brain.manifest.json"), readFileSync(manifestPath));
    }
    const aliasDirectory = join(directory, "task-alias");
    symlinkSync(realpathSync.native(targetDirectory), aliasDirectory, process.platform === "win32" ? "junction" : "dir");
    const taskPath = join(aliasDirectory, "brain.manifest.json");
    const name = String.raw`\Financial Brain\daily-refresh-0000000000000000`;
    const harness = productionHarness(manifestPath);
    const native = attachBridge(harness, manifestPath, {
      tasks: [{ name, action: `brain load '${taskPath.replaceAll("'", "''")}' --only google_drive` }],
    });
    assert.equal(native.rows.get(name).action.includes(realpathSync.native(manifestPath)), false,
      "fixture cannot be detected by the old manifest substring check");
    if (arm === "same-file") {
      await assert.rejects(() => cmdUpdate(manifestPath, harness.options), /Task Scheduler/);
      assert.equal(harness.events.includes("deploy:paused"), false);
    } else {
      await cmdUpdate(manifestPath, harness.options);
      assert.ok(harness.events.includes("migration"), "different-file control reaches update");
    }
    assert.ok(native.calls.some(({ args }) => args.includes("/XML")), "unbound-task decision read the action");
    assert.equal(native.mutations().length, 0, "a differently named task is never adopted");
    assert.equal(native.rows.get(name).enabled, true);
  }));
}

test("bridge manifest comparison resolves both paths before applying platform case semantics", async () => {
  const { sameManifestFile } = await import("../operations/windows-update-bridge.mjs");
  const taskPath = String.raw`C:\Fixture\BRAIN.manifest.json`;
  const manifestPath = String.raw`c:\fixture\brain.manifest.json`;
  for (const platform of ["win32", "darwin", "linux"]) {
    const reads = [];
    assert.equal(sameManifestFile(taskPath, manifestPath, {
      platform, realpath: (path) => { reads.push(path); return path; },
    }), platform === "win32");
    assert.deepEqual(reads, [taskPath, manifestPath], "case comparison requires both successful resolutions");
    for (const missing of [taskPath, manifestPath]) {
      const attempts = [];
      assert.equal(sameManifestFile(taskPath, manifestPath, {
        platform, realpath: (path) => {
          attempts.push(path);
          if (path === missing) throw new Error("fixture path unavailable");
          return path;
        },
      }), false, "unresolvable case-only spelling does not bind");
      assert.ok(attempts.includes(missing), "negative arm reached the failed resolution");
    }
  }
});


function bridgeTransaction(harness, manifestPath) {
  return readDailyRefreshUpdateTransaction(harness.plan.identity, {
    home: dirname(manifestPath), manifestPath, machineLockRoot: harness.machineLockRoot,
  });
}

test("the paused old bridge keeps the owner's words for a change that is not confirmed", async () => {
  for (const [supportCode, platform, words] of [
    ["MIGRATION_STILL_APPLYING", "darwin", /^Your update is not confirmed yet\..*Please do not start it again\./u],
    ["MIGRATION_STILL_APPLYING", "win32", /^Your update is not confirmed yet\. Please do not start it again\. Say "Help with my Brain"\.$/u],
    ["NETWORK_UNREACHABLE", "win32", /^This computer could not reach your Brain\./u],
  ]) await withFixture(async ({ manifestPath }) => {
    const harness = productionHarness(manifestPath);
    attachBridge(harness, manifestPath, { tasks: [{}] });
    let reached = 0;
    harness.options.upgradeOptions.cmdMigrate = async () => {
      reached++;
      throw Object.assign(new Error("fixture migration failure"), { supportCode });
    };
    await assert.rejects(() => cmdUpdate(manifestPath, { ...harness.options, platform }), (error) => {
      assert.match(error.message, /daily imports stay paused until the update is retried and completes/i);
      assert.equal(error.supportCode, supportCode);
      assert.match(error.ownerMessage, words);
      return true;
    });
    assert.equal(reached, 1);
  });
});

// RR-03 reviewer probe: exercise cmdUpdate/cmdUpgrade, not a stand-in catch.
for (const failure of ["convergence", "health:active-final", "health:paused", "deploy:paused", "migration"]) {
  test(`Windows post-boundary ${failure} failure keeps the old bridge paused`, async () => {
    await withFixture(async ({ manifestPath }) => {
      const harness = productionHarness(manifestPath, { failStage: () => failure });
      const native = attachBridge(harness, manifestPath, { tasks: [{}] });
      await assert.rejects(() => cmdUpdate(manifestPath, harness.options), (error) => {
        assert.match(error.message, /fixture .*failure/);
        assert.match(error.message, /daily imports stay paused until the update is retried and completes/i);
        return true;
      });
      const decision = failure === "migration" ? "migration:statement-dispatched" : failure;
      assert.ok(harness.events.includes(decision), "injected failure reached its remote decision point");
      if (failure === "convergence") {
        assert.ok(harness.events.includes("migration:statement-dispatched"));
        assert.ok(harness.events.includes("deploy:active"));
        assert.ok(harness.events.includes("health:active-cutover"));
      }
      assert.equal(harness.finish.length, 0);
      assert.equal(native.rows.get(BRIDGE_NAME).enabled, false, "old runner cannot resume against changed remote state");
      assert.deepEqual(native.mutations().map(({ args }) => args.at(-1)), ["/DISABLE"]);
      const receipt = bridgeTransaction(harness, manifestPath);
      assert.equal(receipt.bridge_snapshots[0].state, "paused");
      assert.equal(receipt.remote_mutation_may_have_started, true);
    });
  });
}

test("Windows remote mutation intent is durable before the first deployment dispatch", async () => {
  await withFixture(async ({ manifestPath }) => {
    const harness = productionHarness(manifestPath);
    const native = attachBridge(harness, manifestPath, { tasks: [{}] });
    const deploy = harness.options.upgradeOptions.cmdDeploy;
    let deployments = 0;
    harness.options.upgradeOptions.cmdDeploy = async (...args) => {
      deployments += 1;
      const receipt = bridgeTransaction(harness, manifestPath);
      assert.equal(receipt.remote_mutation_may_have_started, true, "intent is persisted before invoking deploy");
      assert.equal(receipt.bridge_snapshots[0].state, "paused");
      return deploy(...args);
    };
    await cmdUpdate(manifestPath, harness.options);
    assert.equal(deployments, 2);
    assert.equal(native.rows.size, 0, "verified successful update is the retirement control");
    assert.equal(bridgeArchive(manifestPath).remote_mutation_may_have_started, true);
  });
});

test("Windows restart retains the mutation boundary through preflight refusal until verified retirement", async () => {
  await withFixture(async ({ manifestPath }) => {
    const first = productionHarness(manifestPath, { failStage: () => "convergence" });
    const original = attachBridge(first, manifestPath, { tasks: [{}] });
    await assert.rejects(() => cmdUpdate(manifestPath, first.options), /convergence/);
    assert.ok(first.events.includes("convergence"));
    const transaction = bridgeTransaction(first, manifestPath);
    assert.equal(transaction.remote_mutation_may_have_started, true);
    assert.equal(original.rows.get(BRIDGE_NAME).enabled, false);

    // Fresh orchestration and native adapters retain only durable receipt and task state.
    const retry = productionHarness(manifestPath, { failStage: () => "preflight" });
    const resumed = attachBridge(retry, manifestPath, { tasks: [...original.rows.values()] });
    await assert.rejects(() => cmdUpdate(manifestPath, retry.options), (error) => {
      assert.match(error.message, /fixture preflight refusal/);
      assert.match(error.message, /daily imports stay paused until the update is retried and completes/i);
      return true;
    });
    assert.ok(retry.events.includes("install-state-preflight"));
    assert.equal(retry.events.includes("deploy:paused"), false);
    assert.equal(resumed.mutations().length, 0, "restart must not reset the persisted boundary to pre-change");
    assert.equal(resumed.rows.get(BRIDGE_NAME).enabled, false);
    assert.equal(bridgeTransaction(retry, manifestPath).bridge_snapshots[0].state, "paused");
    assert.equal(bridgeTransaction(retry, manifestPath).transaction_id, transaction.transaction_id);

    const completed = productionHarness(manifestPath);
    const final = attachBridge(completed, manifestPath, { tasks: [...resumed.rows.values()] });
    await cmdUpdate(manifestPath, completed.options);
    assert.ok(completed.events.includes("health:active-final"));
    assert.equal(completed.state().enabled, true);
    assert.deepEqual(final.mutations().map(({ args }) => args[0]), ["/Delete"]);
    assert.equal(final.rows.size, 0);
    assert.equal(bridgeTransaction(completed, manifestPath), null);
    assert.equal(bridgeArchive(manifestPath).bridge_snapshots[0].state, "retired");
  });
});


for (const failure of ["disable-response", "disable-readback"]) {
  test(`Windows pre-change ${failure} failure restores an ambiguously disabled bridge`, async () => {
    await withFixture(async ({ manifestPath }) => {
      const harness = productionHarness(manifestPath);
      const native = attachBridge(harness, manifestPath, { tasks: [{}] });
      const spawn = native.options.spawn;
      let refuseReadback = false;
      let refusals = 0;
      native.options.spawn = (command, args, child) => {
        const result = spawn(command, args, child);
        if (args.includes("/DISABLE")) {
          assert.equal(native.rows.get(BRIDGE_NAME).enabled, false, "disable took effect before the ambiguous response");
          if (failure === "disable-response") { refusals += 1; return { status: 1 }; }
          refuseReadback = true;
        } else if (args.includes("/XML") && refuseReadback) {
          refuseReadback = false;
          refusals += 1;
          return { status: 1 };
        }
        return result;
      };
      await assert.rejects(() => cmdUpdate(manifestPath, harness.options), /Task Scheduler/);
      assert.equal(refusals, 1, "the native refusal decision was reached once");
      assert.deepEqual(native.mutations().map(({ args }) => args.at(-1)), ["/DISABLE", "/ENABLE"]);
      assert.equal(native.rows.get(BRIDGE_NAME).enabled, true);
      assert.equal(harness.events.includes("deploy:paused"), false);
      const receipt = bridgeTransaction(harness, manifestPath);
      assert.equal(receipt.remote_mutation_may_have_started, false);
      assert.equal(receipt.bridge_snapshots[0].state, "restored");
    });
  });
}

test("Windows non-outbox compatibility path records intent before invoking migration", async () => {
  await withFixture(async ({ manifestPath }) => {
    const manifest = manifestFixture();
    manifest.infrastructure.cloudflare.storage = "supabase";
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const harness = productionHarness(manifestPath);
    const native = attachBridge(harness, manifestPath, { tasks: [{}] });
    let migrations = 0;
    harness.options.upgradeOptions.cmdMigrate = async () => {
      migrations += 1;
      assert.equal(bridgeTransaction(harness, manifestPath).remote_mutation_may_have_started, true);
      throw new Error("fixture migration statement failure");
    };
    await assert.rejects(() => cmdUpdate(manifestPath, harness.options), /fixture migration statement failure/);
    assert.equal(migrations, 1);
    assert.equal(harness.events.some((event) => event.startsWith("deploy:")), false, "migration is the first mutation in this path");
    assert.equal(native.rows.get(BRIDGE_NAME).enabled, false);
    assert.deepEqual(native.mutations().map(({ args }) => args.at(-1)), ["/DISABLE"]);
    assert.equal(bridgeTransaction(harness, manifestPath).bridge_snapshots[0].state, "paused");
  });
});

// An opaque task under the expected bridge name binds this Brain, but has no
// installer ownership proof. Refusal must name the exact task and safe remedy.
test("unrecognized bridge refusal explains the exact task and recovery", () => {
  for (const recognized of [true, false]) {
    const native = bridgeNativeHarness({ tasks: [{ ...(recognized ? {} : { action: "Write-Output 'brain.example.invalid'" }) }] });
    const guard = boundaryGuard(native.options);
    if (recognized) assert.equal(guard.capture(guard.inventory()).length, 1, "recognized green control reaches capture");
    else assert.throws(() => guard.capture(guard.inventory()), error => {
      assert.equal(error.name, "WindowsDailyTaskRepairRequired");
      assert.ok(error.message.includes(BRIDGE_NAME));
      assert.match(error.message, /not created by the installer/i);
      assert.match(error.message, /back up.*XML.*remove only this task.*rerun the update/is);
      assert.doesNotMatch(error.message, /unexpected error|bug in the installer/i);
      return true;
    });
    assert.ok(native.calls.some(({ args }) => args.includes("/XML")), "refusal reached real native adapter observation");
    assert.equal(native.mutations().length, 0);
  }
});


for (const recovery of ["restore", "retire"]) {
  test(`FIX-2 bridge omitted Enabled survives field-shaped ${recovery} and refuses edits`, () => {
    for (const changed of [false, true]) {
      const native = bridgeNativeHarness({ tasks: [{}], fieldShape: true });
      const first = boundaryGuard(native.options);
      const inventory = first.inventory();
      assert.equal(inventory.entries.length, 1, "inventory found the bound enabled task");
      assert.equal(inventory.entries[0].enabled, true);
      const receipts = first.capture(inventory);
      first.pause(receipts, () => {});
      assert.equal(receipts[0].state, "paused");
      assert.equal(native.rows.get(BRIDGE_NAME).enabled, false);
      assert.equal(native.mutations().length, 1, "pause reached disable and readback");
      if (changed) native.rows.get(BRIDGE_NAME).extraSettings = "<Priority>4</Priority>";
      const before = native.calls.length;
      const resumed = boundaryGuard(native.options);
      const recover = () => resumed[recovery](JSON.parse(JSON.stringify(receipts)), () => {});
      if (changed) assert.throws(recover, /Task Scheduler/);
      else recover();
      assert.ok(native.calls.slice(before).some(({ args }) => args.includes("/XML")), "recovery checked the saved definition");
      assert.equal(native.mutations().length, changed ? 1 : 2, "foreign edit causes zero recovery mutations");
      if (changed) assert.equal(native.rows.get(BRIDGE_NAME).enabled, false);
      else assert.equal(native.rows.has(BRIDGE_NAME), recovery === "restore");
    }
  });
}


for (const recovery of ["restore", "retire"]) for (const transport of ["text", "console"]) {
  test(`FIX-2 bridge reads saved v1 receipts and captures only v2 (${recovery}, ${transport})`, () => {
    for (const changed of [false, true]) {
      const native = bridgeNativeHarness({ tasks: [{ extraSettings: transport === "console" ? "<Label>é</Label>" : "" }], explicitEnabled: true });
      let originalPipe;
      if (transport === "console") {
        const spawn = native.options.spawn;
        native.options.spawn = (command, args, child) => {
          if (command.endsWith("powershell.exe")) {
            native.calls.push({ command, args });
            const raw = spawn(String.raw`C:\Windows\System32\schtasks.exe`, ["/Query", "/TN", BRIDGE_NAME, "/XML"], child);
            return { status: 0, stdout: Buffer.from(`\ufeff${raw.stdout.replaceAll("><", ">\r\n  <")}`, "utf16le") };
          }
          const result = spawn(command, args, child);
          if (args.includes("/XML")) {
            originalPipe ??= result.stdout;
            return { ...result, stdout: Buffer.from(result.stdout, "utf8") };
          }
          return result;
        };
      }
      const guard = boundaryGuard(native.options);
      const inventory = guard.inventory();
      const receipts = guard.capture(inventory);
      const digest = (...fields) => `sha256:${boundaryHash("sha256").update(fields.map(value => `${Buffer.byteLength(value, "utf8")}:${value},`).join(""), "utf8").digest("hex")}`;
      const entry = inventory.entries[0];
      if (transport === "console") {
        assert.equal(entry.legacy_definition, originalPipe.replace(/<Enabled>(true|false)<\/Enabled>/u, "<Enabled/>"), "v1 retains the exact old console serialization despite the Unicode export");
        assert.ok(native.calls.some(({ args }) => args.includes("-EncodedCommand")), "console path reached Unicode export");
      }
      assert.equal(receipts[0].definition_hash, digest("bridge-definition-v2", receipts[0].binding_hash, BRIDGE_NAME, BRIDGE_SID, entry.definition));
      receipts[0].definition_hash = digest("bridge-definition-v1", receipts[0].binding_hash, BRIDGE_NAME, BRIDGE_SID, entry.legacy_definition);
      guard.pause(receipts, () => {});
      assert.equal(receipts[0].state, "paused", "v1 receipt authorizes the exact original pause");
      if (changed) native.rows.get(BRIDGE_NAME).extraSettings = "<Priority>4</Priority>";
      const before = native.calls.length;
      const resumed = boundaryGuard(native.options);
      const resume = () => {
        const hydrated = resumed.capture(resumed.inventory(), JSON.parse(JSON.stringify(receipts)));
        resumed[recovery](hydrated, () => {});
      };
      if (changed) assert.throws(resume, /Task Scheduler/);
      else resume();
      assert.ok(native.calls.slice(before).some(({ args }) => args.includes("/XML")), "saved v1 proof was compared to native XML");
      assert.equal(native.mutations().length, changed ? 1 : 2);
      if (changed) assert.equal(native.rows.get(BRIDGE_NAME).enabled, false);
    }
  });
}

test("FIX-2 bridge omitted default does not admit malformed enabled fields", () => {
  for (const extraSettings of ["", "<Enabled/>", "<Enabled>maybe</Enabled>", "<Enabled>true</Enabled><Enabled>false</Enabled>"]) {
    const native = bridgeNativeHarness({ tasks: [{ extraSettings }] });
    const guard = boundaryGuard(native.options);
    if (extraSettings) assert.throws(() => guard.inventory(), /Task Scheduler/);
    else assert.equal(guard.inventory().entries[0].enabled, true, "omitted enabled control");
    assert.ok(native.calls.some(({ args }) => args.includes("/XML")), "enabled-state validation reached XML readback");
    assert.equal(native.mutations().length, 0);
  }
});


for (const recovery of ["restore", "retire"]) for (const timing of ["during-com", "before-mutation"]) {
  test(`FIX-3 v1 bridge ${recovery} binds ${timing} to the same observation`, () => {
    for (const changed of [false, true]) {
      const native = bridgeNativeHarness({ tasks: [{ extraSettings: "<Label>é</Label>" }], explicitEnabled: true });
      const baseSpawn = native.options.spawn;
      let racing = false; let decisionReads = 0; let injected = false;
      const mutate = () => {
        injected = true;
        if (changed) native.rows.get(BRIDGE_NAME).extraSettings += "<Hidden>true</Hidden><Priority>4</Priority>";
      };
      native.options.spawn = (command, args, child) => {
        if (command.endsWith("powershell.exe")) {
          native.calls.push({ command, args });
          if (racing && timing === "during-com" && !injected) mutate();
          const result = baseSpawn(String.raw`C:\Windows\System32\schtasks.exe`, ["/Query", "/TN", BRIDGE_NAME, "/XML"], child);
          return { status: 0, stdout: Buffer.from(`\ufeff${result.stdout}`, "utf16le") };
        }
        if (racing && args.includes("/XML") && ++decisionReads === 3 && timing === "before-mutation") mutate();
        const result = baseSpawn(command, args, child);
        return args.includes("/XML") && result.status === 0 ? { ...result, stdout: Buffer.from(result.stdout, "latin1") } : result;
      };
      const guard = boundaryGuard(native.options);
      const inventory = guard.inventory();
      const receipts = guard.capture(inventory);
      const entry = inventory.entries[0];
      const fields = ["bridge-definition-v1", receipts[0].binding_hash, BRIDGE_NAME, BRIDGE_SID, entry.legacy_definition];
      receipts[0].definition_hash = `sha256:${boundaryHash("sha256").update(fields.map(value => `${Buffer.byteLength(value, "utf8")}:${value},`).join(""), "utf8").digest("hex")}`;
      guard.pause(receipts, () => {});
      assert.equal(receipts[0].state, "paused");
      const before = native.mutations().length;
      racing = true;
      const resume = () => guard[recovery](receipts, () => {});
      if (changed) assert.throws(resume, /Task Scheduler/);
      else resume();
      assert.equal(injected, true, "both arms reached the edit injection point");
      assert.equal(native.mutations().length - before, changed ? 0 : 1);
      if (changed) assert.equal(native.rows.get(BRIDGE_NAME).enabled, false, "edited task remains paused and present");
      else assert.equal(receipts[0].state, recovery === "restore" ? "restored" : "retired");
    }
  });
}

for (const fault of ["preflight", "bookmark-capture", "bookmark-save", "dispatch"]) {
  test(`S2 pre-mutation schedule restoration: ${fault}`, async () => {
    await withFixture(async ({ manifestPath }) => {
      const h = productionHarness(manifestPath);
      let preflight = 0, capture = 0, persist = 0, dispatch = 0;
      const query = h.options.upgradeOptions.d1Query;
      h.options.upgradeOptions.d1Query = async (...args) => {
        if (args[2].includes("SELECT * FROM install_state")) {
          preflight++;
          if (fault === "preflight") throw new Error("fixture preflight failure");
        }
        return query(...args);
      };
      h.options.upgradeOptions.cf = async () => {
        capture++;
        if (fault === "bookmark-capture") throw new Error("fixture bookmark failure");
        return { bookmark: "fixture-bookmark" };
      };
      h.options.upgradeOptions.saveUpgradeBookmark = () => {
        persist++;
        if (fault === "bookmark-save") throw new Error("fixture persistence failure");
      };
      h.options.upgradeOptions.cmdDeploy = async () => {
        dispatch++;
        throw new Error("fixture lost dispatch reply");
      };
      await assert.rejects(cmdUpdate(manifestPath, h.options));
      assert.equal(preflight, 1, "the real install preflight was reached");
      assert.ok(h.events.includes("schedule:false"), "native pause was reached");
      assert.equal(capture, fault === "preflight" ? 0 : 1);
      assert.equal(persist, ["preflight", "bookmark-capture"].includes(fault) ? 0 : 1);
      assert.equal(dispatch, fault === "dispatch" ? 1 : 0);
      assert.equal(h.state().enabled, fault !== "dispatch", "only proven non-dispatch permits restoration");
      assert.equal(h.finish.length, 0);
      const transaction = readDailyRefreshUpdateTransaction(h.plan.identity, {
        home: dirname(manifestPath), manifestPath, machineLockRoot: h.machineLockRoot,
      });
      if (fault === "dispatch") assert.equal(transaction.remote_mutation_may_have_started, true);
      else assert.equal(transaction, null, "exact prior schedule readback clears the fence");
    });
  });
}

test("S2 daily restore failure is incomplete and preserves a recovery location", async () => {
  await withFixture(async ({ manifestPath }) => {
    const h = productionHarness(manifestPath, { failRestore: true });
    let failure;
    try { await cmdUpdate(manifestPath, h.options); } catch (error) { failure = error; }
    assert.ok(h.events.includes("health:active-final"), "the verified remote runtime reached restoration");
    assert.equal(h.events.includes("acceptance"), false, "failed restore stops before advisory acceptance");
    assert.ok(h.events.includes("schedule:true"), "the native restore decision was reached");
    assert.equal(h.state().enabled, false);
    const transaction = readDailyRefreshUpdateTransaction(h.plan.identity, {
      home: dirname(manifestPath), manifestPath, machineLockRoot: h.machineLockRoot,
    });
    assert.equal(transaction.phase, "recovery_required");
    assert.ok(failure, "incomplete local restoration must reject");
    assert.match(failure.message, /daily.*recovery|recovery.*daily/i);
    assert.equal(h.finish.length, 0, "no ordinary Done footer");
  });
});

test("S2 failed advisory acceptance cannot claim normal operation or no loss", async () => {
  await withFixture(async ({ manifestPath }) => {
    const h = productionHarness(manifestPath);
    let acceptance = 0;
    h.options.upgradeOptions.cmdTest = async () => { acceptance++; throw new Error("fixture acceptance failure"); };
    let failure;
    try { await cmdUpdate(manifestPath, h.options); } catch (error) { failure = error; }
    assert.equal(acceptance, 1);
    assert.ok(h.events.includes("health:active-final"));
    assert.ok(h.events.includes("deploy:active"));
    assert.equal(h.state().enabled, true, "verified active runtime resumes daily despite hard acceptance failure");
    assert.equal(failure, undefined, "answer-check failure is advisory after verified local completion");
    assert.equal(h.completions.at(-1).status, "attention");
    assert.equal(h.completions.at(-1).updateComplete, true);
    assert.match(h.completions.at(-1).message, /Your update is in\. The remaining checks will run again after the next daily refresh/u);
    assert.equal(readDailyRefreshUpdateTransaction(h.plan.identity, { home: dirname(manifestPath) }), null,
      "daily recovery fence clears only after exact readback");
    assert.ok(h.bookmarkWriter.receipts.some(row => row.acceptance_failures?.some(check =>
      check.name === "full acceptance test" && check.reason_code === "acceptance-check-unavailable")),
    "the safe failing row remains in the recovery bookmark");
    assert.doesNotMatch(h.completions.at(-1).message, /working normally|nothing was lost|passed its checks/i);
    assert.equal(h.finish.length, 1, "local completion is reported without claiming acceptance passed");
    assert.doesNotMatch(h.finish[0], /passed its checks/iu);
  });
});

for (const arm of ["empty", "after-empty-read", "during-upload", "already-paused", "interrupted", "stale-projection", "unreadable-state"]) {
  test(`S2 bounded paused queue completion: ${arm}`, async () => {
    await withFixture(async ({ manifestPath }) => {
      const h = productionHarness(manifestPath);
      let queued = arm === "already-paused" ? 1 : 0;
      let paused = arm === "already-paused", bootstrap = 0, reads = 0, preparations = 0, interrupted = false;
      let version = "0.4.7";
      const events = [];
      h.options.readUpdateBacklog = async () => ({ pending: queued, ...(paused ? { paused_for_upgrade: true } : {}) });
      h.options.upgradeOptions.readUpdateBacklog = async () => {
        reads++;
        const receipt = { pending: queued, ...(paused ? { paused_for_upgrade: true } : {}) };
        if (arm === "after-empty-read") queued = 1;
        return receipt;
      };
      h.options.upgradeOptions.d1Query = async (_account, _db, sql, params) => {
        if (/AS has_documents/u.test(sql)) return { results: [{ has_documents: 0, had_documents: 0 }] };
        if (sql.includes("sqlite_master")) return { results: [{ name: "install_state" }] };
        if (sql.includes("SELECT * FROM install_state")) return { results: [{ product_version: version, schema_version: 54, client_slug: "fixture" }] };
        if (sql.includes("vector_projection_status AS status")) {
          preparations++;
          if (arm === "unreadable-state") return { results: [] };
          return { results: [{ status: arm === "stale-projection" ? "bootstrap_required" : queued ? "pending" : "verified", has_outbox: queued ? 1 : 0,
            schema_version: 54, protocol: "bootstrap-v2" }] };
        }
        if (sql.includes("vector_drain_lease_owner")) return { results: [{ owner: null, expires_at: null, in_flight: 0 }] };
        if (sql.includes("expected_vectors")) return { results: [{ expected_vectors: 1 }] };
        if (sql.includes("UPDATE install_state SET last_upgraded_at")) version = params[1];
        if (sql === "SELECT product_version FROM install_state WHERE id = 1") return { results: [{ product_version: version }] };
        return { results: [] };
      };
      h.options.upgradeOptions.cmdDeploy = async (_path, opts) => {
        paused = opts.pauseVectorDrainForUpgrade;
        events.push(paused ? "pause-upload" : "active-upload");
        if (paused && ["during-upload", "interrupted", "stale-projection", "unreadable-state"].includes(arm)) queued = 1;
      };
      h.options.upgradeOptions.cmdHealth = async (_path, opts) => {
        events.push(`health:${opts.expectDrainMode}`);
        if (opts.prepareProjectionReadiness) await opts.prepareProjectionReadiness();
        if (opts.requireProjectionReady && queued) throw new Error("fixture queued projection");
      };
      h.options.upgradeOptions.cmdBootstrap = async (_path, opts) => {
        bootstrap++;
        if (queued > 0) {
          assert.equal(opts.maxDurationMs, 15 * 60_000);
          assert.equal(opts.maxRounds, 256);
          await opts.beforeRequest();
          await opts.afterRequest();
          if (arm === "interrupted" && !interrupted) {
            interrupted = true;
            throw new Error("fixture completion interrupted");
          }
        }
        assert.equal(paused, true, "completion never forces unpause");
        events.push(`bootstrap:${queued}`);
        queued = 0;
        return { epoch: 1, total: 1, confirmed: 1, remaining: 0, rounds: 1, complete: true, vector_ready: true };
      };
      let failure;
      try { await cmdUpdate(manifestPath, h.options); } catch (error) { failure = error; }
      if (arm === "interrupted") {
        assert.ok(failure);
        assert.equal(queued, 1);
        assert.equal(paused, true);
        assert.equal(h.state().enabled, false);
        assert.equal(readDailyRefreshUpdateTransaction(h.plan.identity, {
          home: dirname(manifestPath), manifestPath, machineLockRoot: h.machineLockRoot,
        }).remote_mutation_may_have_started, true);
        failure = undefined;
        try { await cmdUpdate(manifestPath, h.options); } catch (error) { failure = error; }
      }
      if (["stale-projection", "unreadable-state"].includes(arm)) {
        assert.ok(preparations > 0, "state refusal decision was reached");
        assert.ok(failure);
        assert.equal(queued, 1, "refusal retains all accepted work");
        assert.equal(bootstrap, 0);
        assert.equal(events.includes("active-upload"), false);
      } else {
        assert.equal(failure, undefined, "an accepted pause-window queue has a supported completion path");
        assert.equal(reads, arm === "interrupted" ? 2 : 1);
        assert.ok(preparations > 0);
        assert.ok(bootstrap >= 1);
        if (arm !== "empty") assert.ok(events.includes("bootstrap:1"), "completion reached the nonempty queue");
        assert.equal(queued, 0);
        assert.equal(paused, false);
        assert.equal(h.state().enabled, true);
        assert.equal(h.finish.length, 1);
      }
    });
  });
}

for (const operation of ["whoami", "/Query", "/Change", "/Delete"]) {
  for (const timeout of [false, true]) test(`S2 bounded bridge ${operation}: timeout=${timeout}`, async () => {
    await withFixture(async ({ directory, manifestPath }) => {
      const { createNativeWindowsBridgeAdapter } = await import("../operations/windows-update-bridge.mjs");
      const h = bridgeNativeHarness({ manifestPath, tasks: [{}] });
      const calls = [];
      const spawn = h.options.spawn;
      const adapter = createNativeWindowsBridgeAdapter({ ...h.options, home: directory,
        spawn: (command, args, child) => {
          const op = command.endsWith("whoami.exe") ? "whoami" : args[0];
          calls.push({ operation: op, timeout: child.timeout });
          if (op === operation && timeout) return { status: null, error: Object.assign(new Error("fixture deadline"), { code: "ETIMEDOUT" }), signal: "SIGTERM" };
          return spawn(command, args, child);
        },
      });
      let failure;
      try {
        if (operation === "whoami") adapter.currentSid();
        else {
          const observed = adapter.read(BRIDGE_NAME);
          if (operation === "/Change") adapter.setEnabled(BRIDGE_NAME, false, { expected: observed });
          if (operation === "/Delete") adapter.remove(BRIDGE_NAME, { expected: observed });
        }
      } catch (error) { failure = error; }
      assert.ok(calls.some(call => call.operation === operation));
      if (timeout) assert.ok(calls.every(call => Number.isInteger(call.timeout) && call.timeout > 0 && call.timeout <= 60_000));
      if (timeout) assert.ok(failure, "timeout retains recovery, never absent or successful");
      else assert.equal(failure, undefined);
    });
  });
}

test("S2 unknown scheduler inspection stops before remote dispatch", async () => {
  await withFixture(async ({ manifestPath }) => {
    const h = productionHarness(manifestPath);
    let reads = 0;
    h.adapter.read = () => { reads++; throw Object.assign(new Error("fixture scheduler timeout"), { code: "DAILY_REFRESH_INSPECTION_UNKNOWN" }); };
    let failure;
    try { await cmdUpdate(manifestPath, h.options); } catch (error) { failure = error; }
    assert.equal(reads, 1);
    assert.ok(h.events.includes("verification"));
    assert.ok(failure);
    assert.equal(h.events.includes("deploy:paused"), false);
    assert.equal(h.state().enabled, true);
    assert.equal(h.finish.length, 0);
  });
});

test("S2 active local ingest owns the update boundary until it releases custody", async () => {
  await withFixture(async ({ manifestPath }) => {
    const { acquireBrainLifecycleLock } = await import("../operations/brain-lifecycle-lock.mjs");
    const h = productionHarness(manifestPath);
    const lock = acquireBrainLifecycleLock({ manifestPath, operation: "ingest", platform: "win32", machineLockRoot: h.machineLockRoot });
    h.options.lifecycleLockWaitMs = 0;
    try {
      await assert.rejects(cmdUpdate(manifestPath, h.options), error => {
        assert.equal(error.supportCode, "UPDATE_BRAIN_BUSY", "the real lifecycle custody decision was reached");
        assert.match(error.message, /lock is held by ingest/i);
        assert.doesNotMatch(error.message, /internet connection dropped/i);
        return true;
      });
      assert.equal(h.events.length, 0);
      assert.equal(h.state().enabled, true);
    } finally { lock.release(); }
    await cmdUpdate(manifestPath, h.options);
    assert.ok(h.events.includes("deploy:paused"));
    assert.ok(h.events.includes("acceptance"));
    assert.equal(h.state().enabled, true);
  });
});

test("audit R1 private child leaves pre-dispatch task restoration to package rollback", async () => {
  const outcomeEnv = "BRAIN_PRIVATE_UPDATE_OUTCOME", bindingEnv = "BRAIN_PRIVATE_UPDATE_BINDING";
  const priorOutcome = process.env[outcomeEnv], priorBinding = process.env[bindingEnv];
  try {
    await withFixture(async ({ directory, manifestPath }) => {
      const harness = productionHarness(manifestPath, { failStage: () => "preflight" });
      const pin = brainCli.pinUpdateManifest(manifestPath);
      const { privateOfferTarget } = await import("../operations/private-update-offer.mjs");
      process.env[bindingEnv] = JSON.stringify({ target: privateOfferTarget(pin.manifest), fingerprint: pin.fingerprint });
      process.env[outcomeEnv] = join(directory, "outcome.json");
      await assert.rejects(cmdUpdate(manifestPath, harness.options), /fixture preflight refusal/);
      assert.ok(harness.events.includes("install-state-preflight"), "the real pre-dispatch failure was reached");
      assert.ok(harness.events.includes("schedule:false"), "the daily pause was reached");
      assert.equal(harness.state().enabled, false, "the parent must restore its runtime before imports can resume");
      assert.equal(harness.events.includes("schedule:true"), false);
      assert.equal(JSON.parse(readFileSync(process.env[outcomeEnv], "utf8")).remote, "not_started");
      assert.equal(readDailyRefreshUpdateTransaction(harness.plan, {
        home: directory, manifestPath, platform: "win32", machineLockRoot: harness.machineLockRoot,
      }).remote_mutation_may_have_started, false);
    });
  } finally {
    if (priorOutcome === undefined) delete process.env[outcomeEnv]; else process.env[outcomeEnv] = priorOutcome;
    if (priorBinding === undefined) delete process.env[bindingEnv]; else process.env[bindingEnv] = priorBinding;
  }
  await withFixture(async ({ manifestPath }) => {
    const control = productionHarness(manifestPath, { failStage: () => "preflight" });
    await assert.rejects(cmdUpdate(manifestPath, control.options), /fixture preflight refusal/);
    assert.ok(control.events.includes("install-state-preflight"));
    assert.equal(control.state().enabled, true, "the ordinary update still restores its original task");
    assert.ok(control.events.includes("schedule:true"));
  });
});

test("audit R2 private child defers historical bridge restoration to its parent", async () => {
  const outcomeEnv = "BRAIN_PRIVATE_UPDATE_OUTCOME", bindingEnv = "BRAIN_PRIVATE_UPDATE_BINDING";
  const priorOutcome = process.env[outcomeEnv], priorBinding = process.env[bindingEnv];
  try {
    for (const privateChild of [true, false]) {
      await withFixture(async ({ directory, manifestPath }) => {
        const harness = productionHarness(manifestPath, { failStage: () => "preflight" });
        const native = attachBridge(harness, manifestPath, { tasks: [{}] });
        const pin = brainCli.pinUpdateManifest(manifestPath);
        const { privateOfferTarget } = await import("../operations/private-update-offer.mjs");
        if (privateChild) {
          process.env[bindingEnv] = JSON.stringify({ target: privateOfferTarget(pin.manifest), fingerprint: pin.fingerprint });
          process.env[outcomeEnv] = join(directory, "outcome.json");
        } else { delete process.env[bindingEnv]; delete process.env[outcomeEnv]; }
        await assert.rejects(cmdUpdate(manifestPath, harness.options), /fixture preflight refusal/);
        assert.ok(harness.events.includes("install-state-preflight"), "production pre-dispatch failure reached");
        assert.ok(harness.events.includes("bridge:disable"), "bridge pause reached");
        assert.equal(native.rows.get(BRIDGE_NAME).enabled, !privateChild);
        assert.equal(native.calls.some(({ args }) => args.includes("/ENABLE")), !privateChild);
      });
    }
  } finally {
    if (priorOutcome === undefined) delete process.env[outcomeEnv]; else process.env[outcomeEnv] = priorOutcome;
    if (priorBinding === undefined) delete process.env[bindingEnv]; else process.env[bindingEnv] = priorBinding;
  }
});

test("audit R2 private parent receipt with no installed schedulers completes reconciliation", async () => {
  const outcomeEnv = "BRAIN_PRIVATE_UPDATE_OUTCOME", bindingEnv = "BRAIN_PRIVATE_UPDATE_BINDING";
  const priorOutcome = process.env[outcomeEnv], priorBinding = process.env[bindingEnv];
  try {
    await withFixture(async ({ directory, manifestPath }) => {
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      delete manifest.operations.daily_refresh;
      writeFileSync(manifestPath, JSON.stringify(manifest));
      const harness = productionHarness(manifestPath, { activeDailyTransaction: false });
      const { writeDailyRefreshUpdateTransaction } = await import("../operations/daily-refresh-scheduler.mjs");
      const txOptions = { home: directory, manifestPath, platform: "win32", machineLockRoot: harness.machineLockRoot };
      writeDailyRefreshUpdateTransaction({ plan: harness.plan,
        snapshot: { identity: harness.plan.identity, exists: false, enabled: false, definition: null },
        phase: "paused", remoteMutationMayHaveStarted: false }, txOptions);
      const pin = brainCli.pinUpdateManifest(manifestPath);
      const { privateOfferTarget } = await import("../operations/private-update-offer.mjs");
      process.env[bindingEnv] = JSON.stringify({ target: privateOfferTarget(pin.manifest), fingerprint: pin.fingerprint });
      process.env[outcomeEnv] = join(directory, "outcome.json");
      await cmdUpdate(manifestPath, harness.options);
      assert.ok(harness.events.includes("acceptance"), "verified upgrade acceptance reached");
      assert.equal(readDailyRefreshUpdateTransaction(harness.plan, txOptions), null,
        "an empty parent snapshot cannot leave a false recovery hold after success");
      assert.equal(harness.state().exists, false, "the update preserves the absence of a daily task");
    });
  } finally {
    if (priorOutcome === undefined) delete process.env[outcomeEnv]; else process.env[outcomeEnv] = priorOutcome;
    if (priorBinding === undefined) delete process.env[bindingEnv]; else process.env[bindingEnv] = priorBinding;
  }
});


// A parallel test process may hold the same synthetic bridge name. Its lock
// belongs to its own fixture home, never to every test sharing the runner HOME.
test("R4 bridge replacement reaches retirement even when another fixture owns the shared-home lock", async () => {
  for (const occupied of [false, true]) await withFixture(async ({ directory, manifestPath }) => {
    const sharedHome = join(directory, "other-fixture-home");
    const digest = boundaryHash("sha256").update(`${Buffer.byteLength(BRIDGE_NAME)}:${BRIDGE_NAME},`, "utf8").digest("hex");
    const lock = join(sharedHome, ".brain", "schedule-mutations", `bridge-${digest}.lock`);
    if (occupied) {
      mkdirSync(lock, { recursive: true });
      const token = "f".repeat(32);
      writeFileSync(join(lock, `owner-${process.pid}-${token}.json`), JSON.stringify({
        pid: process.pid, token, started_at: BRIDGE_TIME,
      }));
    }
    const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    process.env.HOME = sharedHome; process.env.USERPROFILE = sharedHome;
    try {
      const harness = productionHarness(manifestPath);
      const native = attachBridge(harness, manifestPath, { tasks: [{}] });
      const restore = harness.adapter.setEnabled;
      let replacements = 0;
      harness.adapter.setEnabled = (identity, enabled) => {
        restore(identity, enabled);
        if (enabled) { replacements++; native.rows.get(BRIDGE_NAME).action = "replacement fixture action"; }
      };
      let failure;
      try { await cmdUpdate(manifestPath, harness.options); } catch (error) { failure = error; }
      assert.equal(replacements, 1, `retirement boundary must be reached with sibling lock occupied=${occupied}`);
      assert.match(failure?.message || "", /daily.*recovery|recovery.*daily/i);
      assert.equal(native.rows.get(BRIDGE_NAME).action, "replacement fixture action");
      assert.deepEqual(native.mutations().map(({ args }) => args.at(-1)), ["/DISABLE"]);
      assert.equal(harness.finish.length, 0);
      if (occupied) assert.equal(readdirSync(lock).length, 1, "the sibling lock is never adopted or removed");
    } finally {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
    }
  });
});

// R6: a native Windows run met an intermittent EPERM when a receipt replaced
// its previous version. A virus scan, indexer or sync client can hold either
// name for a moment; the update retries that refusal, bounded, then names it.
test("R6 a Windows update retries transient locks on every receipt, history and manifest replacement", async t => {
  await withFixture(async ({ manifestPath }) => {
    const harness = productionHarness(manifestPath);
    captureWindowsUpdateOutput(t, harness);
    attachBridge(harness, manifestPath, { tasks: [{}] });
    // The version commit models no platform, so only a Windows host retries
    // it here; the direct manifest test below models Windows on any host.
    const manifestCommit = to => process.platform === "win32" && basename(to) === basename(manifestPath);
    const locks = to => isDailyUpdateReceipt(to) || manifestCommit(to);
    const { calls, restore } = injectRenameFaults(t, (from, to, attempt) => locks(to) && attempt <= 2 ? "EPERM" : null);
    // The finished receipt and the fence are removed last; a brief hold on
    // either must not fail an update whose work is complete.
    const removals = path => (isDailyUpdateReceipt(path) && !/[\\/]history[\\/]/u.test(path)) || isRecoveryFence(path);
    const unlinks = injectUnlinkFaults(t, (path, attempt) => removals(path) && attempt <= 2 ? "EBUSY" : null);
    try { await cmdUpdate(manifestPath, harness.options); } finally { restore(); unlinks.restore(); }
    const refused = calls.filter(call => call.code);
    assert.ok(refused.some(call => /daily-update-transactions[\\/]v1-/u.test(call.to)), "the transaction receipt decision was reached");
    assert.ok(refused.some(call => /[\\/]history[\\/]/u.test(call.to)), "the bridge history decision was reached");
    if (process.platform === "win32") assert.ok(refused.some(call => manifestCommit(call.to)), "the manifest version commit decision was reached");
    assert.ok(refusedThenReplaced(calls), "every refused replacement later succeeded from the same staged file");
    const refusedRemovals = unlinks.calls.filter(call => call.code);
    assert.ok(refusedRemovals.some(call => isDailyUpdateReceipt(call.path)), "the finished receipt removal decision was reached");
    assert.ok(refusedRemovals.some(call => isRecoveryFence(call.path)), "the recovery fence removal decision was reached");
    assert.ok(refusedThenRemoved(unlinks.calls), "every refused removal later succeeded for the same file");
    assert.equal(harness.finish.length, 1, "the update completed");
    assert.equal(harness.state().enabled, true);
    assert.equal(JSON.parse(readFileSync(manifestPath, "utf8")).brain.version, PRODUCT_VERSION);
    assert.equal(bridgeArchive(manifestPath).bridge_snapshots[0].state, "retired");
  });
});

test("R6 the manifest version commit retries a transient Windows lock under a fresh pin", async t => {
  await withFixture(async ({ manifestPath }) => {
    const target = to => basename(to) === basename(manifestPath);
    const { calls, restore } = injectRenameFaults(t, (from, to, attempt) => target(to) && attempt <= 2 ? "EBUSY" : null);
    let committed;
    try { committed = brainCli.commitManifestVersion(manifestPath, PRODUCT_VERSION, { platform: "win32" }); } finally { restore(); }
    assert.deepEqual(calls.filter(call => target(call.to)).map(call => call.code), ["EBUSY", "EBUSY", null]);
    assert.equal(committed.brain.version, PRODUCT_VERSION);
    assert.equal(JSON.parse(readFileSync(manifestPath, "utf8")).brain.version, PRODUCT_VERSION);
    assert.equal(readdirSync(dirname(manifestPath)).some(name => name.endsWith(".tmp")), false, "no staged manifest copy remains");
  });
});

// Dispatch is inside the staged upgrade; pause is before it, where a bridge
// wrapper adds update context around the original error.
for (const boundary of ["dispatch", "pause"]) test(`R6 an exhausted Windows receipt lock at ${boundary} stops before deployment with LOCAL_FILE_LOCKED, not a remote code`, async t => {
  await withFixture(async ({ manifestPath }) => {
    const h = productionHarness(manifestPath);
    h.options.platform = "win32";
    if (boundary === "pause") attachBridge(h, manifestPath, { tasks: [{}] });
    const dispatchReceipt = (from, to) => {
      if (!isDailyUpdateReceipt(to)) return false;
      const staged = JSON.parse(readFileSync(from, "utf8"));
      return boundary === "dispatch" ? staged.remote_mutation_may_have_started === true : staged.phase === "preparing";
    };
    const { calls, restore } = injectRenameFaults(t, (from, to) => dispatchReceipt(from, to) ? "EPERM" : null);
    let failure;
    try { await cmdUpdate(manifestPath, h.options); } catch (error) { failure = error; } finally { restore(); }
    const first = calls.find(call => call.code);
    assert.ok(first, "the dispatch receipt decision was reached");
    assert.equal(calls.filter(call => call.from === first.from).length, 6, "one receipt write is bounded to six attempts");
    if (boundary === "dispatch") assert.equal(failure?.supportCode, "LOCAL_FILE_LOCKED");
    else assert.equal(failure?.cause?.supportCode, "LOCAL_FILE_LOCKED", "the bridge wrapper keeps the lock as its cause");
    assert.equal(brainCli.supportErrorCode(failure, { command: "update" }), "LOCAL_FILE_LOCKED");
    assert.equal(h.events.includes("deploy:paused"), false, "no deployment follows an unsaved dispatch receipt");
    await cmdUpdate(manifestPath, h.options);
    assert.equal(h.finish.length, 1, "the same update completes once the lock clears");
    assert.equal(h.state().enabled, true);
  });
});


// A lost native reply must be reconciled through the real adapter and update,
// rather than treating either the requested enable or its error as state proof.
async function interruptedBridgeRestore(t, mode, inspect) {
  await withFixture(async ({ manifestPath }) => {
    const manifest = manifestFixture();
    delete manifest.operations;
    const keyFile = join(dirname(manifestPath), "fixture-admin-key");
    writeFileSync(keyFile, ["synthetic", "fixture", "only"].join("-"), { mode: 0o600 });
    manifest.credentials = { admin_key: { backend: "file", path: keyFile } };
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const harness = productionHarness(manifestPath);
    harness.adapter.read = () => null;
    const output = captureWindowsUpdateOutput(t, harness);
    const native = attachBridge(harness, manifestPath, { tasks: [{}], failRestore: mode === "refused", fieldShape: true, explicitEnabled: true });
    const spawn = native.options.spawn;
    let attempts = 0, interrupted = false, readsAfterInterrupt = 0;
    native.options.spawn = (command, args, child) => {
      if (interrupted && args[0] === "/Query" && args.includes("/XML")) {
        readsAfterInterrupt++;
        if (mode === "interrupted-unreadable") return { status: 0, stdout: "<Task>unreadable</Task>" };
      }
      if (args.includes("/ENABLE")) {
        attempts++;
        assert.ok(harness.events.includes("health:active-final"), "remote verification precedes enable");
        assert.equal(bridgeTransaction(harness, manifestPath).bridge_snapshots[0].state, "paused",
          "durable paused custody exists at the enable decision");
      }
      const result = spawn(command, args, child);
      if (args.includes("/ENABLE") && mode.startsWith("interrupted-")) {
        const row = native.rows.get(BRIDGE_NAME);
        if (mode === "interrupted-disabled") row.enabled = false;
        if (mode === "interrupted-principal") row.sid = BRIDGE_SID.replace(/1001$/u, "1002");
        if (mode === "interrupted-binding") row.action = row.action.replace("brain.manifest.json", "other.manifest.json");
        if (mode === "interrupted-definition") row.extraSettings = "<StartWhenAvailable>true</StartWhenAvailable>";
        interrupted = true;
        return { status: null, signal: "SIGTERM" };
      }
      return result;
    };
    let error;
    try { await cmdUpdate(manifestPath, harness.options); } catch (caught) { error = caught; }
    assert.equal(attempts, 1, "the native enable decision was reached exactly once");
    assert.deepEqual(native.mutations().map(({ args }) => args.at(-1)), ["/DISABLE", "/ENABLE"]);
    assert.ok(native.mutations().every(({ args }) => args.includes(BRIDGE_NAME)), "both mutations keep the original task identity");
    assert.ok(harness.events.includes("health:active-final"), "the remote safety checks reached the enable decision");
    assert.equal(harness.events.includes("acceptance"), !error, "advisory acceptance follows successful native restoration only");
    const receipt = bridgeTransaction(harness, manifestPath);
    await inspect({ harness, native, output: output(), error, receipt, manifestPath, readsAfterInterrupt });
  });
}

test("FIX1 interrupted enable reports the enabled row after readback, with a healthy control", async t => {
  for (const mode of ["healthy", "interrupted-enabled"]) await interruptedBridgeRestore(t, mode, ({
    harness, native, output, error, receipt, readsAfterInterrupt,
  }) => {
    assert.equal(native.rows.get(BRIDGE_NAME).enabled, true);
    t.diagnostic(`mode=${mode} scheduler_enabled=true receipt=${receipt?.phase || "settled"} wrong_paused_wording=${/Daily imports stay paused until/u.test(error?.message || "")}`);
    assert.doesNotMatch(error?.message || "", /Daily imports stay paused until/u,
      "an enabled scheduler row cannot be described as paused");
    assert.equal(error, undefined);
    if (mode.startsWith("interrupted-")) assert.ok(readsAfterInterrupt > 0, "interrupted enable was re-read");
    assert.match(output, /Daily imports keep using the existing Windows task\./u);
    assert.doesNotMatch(output, /Daily update needs attention|old daily task is paused/u);
    assert.match(harness.finish[0], /^✔ Version /u);
  });
});

test("FIX1 interrupted enabled readback settles restored custody, with a healthy control", async t => {
  for (const mode of ["healthy", "interrupted-enabled"]) await interruptedBridgeRestore(t, mode, ({
    harness, native, receipt, manifestPath,
  }) => {
    assert.equal(native.rows.get(BRIDGE_NAME).enabled, true);
    assert.equal(receipt, null, "proved restoration must settle the active recovery receipt");
    assert.equal(bridgeArchive(manifestPath).bridge_snapshots[0].state, "restored");
    assert.equal(harness.finish.length, 1);
  });
});

test("FIX1 interrupted disabled readback keeps paused custody, with an enabled control", async t => {
  for (const mode of ["healthy", "interrupted-disabled"]) await interruptedBridgeRestore(t, mode, ({
    harness, native, output, error, receipt, readsAfterInterrupt,
  }) => {
    const enabled = mode === "healthy";
    assert.equal(native.rows.get(BRIDGE_NAME).enabled, enabled);
    if (enabled) {
      assert.equal(error, undefined);
      assert.equal(receipt, null);
      assert.match(harness.finish[0], /^✔ Version /u);
    } else {
      assert.ok(readsAfterInterrupt > 0, "disabled row was re-read after the interrupted enable");
      assert.equal(receipt?.phase, "recovery_required", "disabled readback cannot settle recovery");
      assert.equal(receipt.bridge_snapshots[0].state, "paused");
      assert.match(error?.message || "", /Daily imports stay paused until/u);
      assert.equal(harness.finish.length, 0);
      assert.doesNotMatch(output, /Daily imports keep using the existing Windows task\./u);
    }
  });
});

test("FIX1 non-interrupted refused enable retains recovery, with a healthy control", async t => {
  for (const mode of ["healthy", "refused"]) await interruptedBridgeRestore(t, mode, ({
    harness, native, output, error, receipt, readsAfterInterrupt,
  }) => {
    assert.equal(readsAfterInterrupt, 0, "ordinary enable outcomes do not enter interrupted readback");
    assert.equal(native.rows.get(BRIDGE_NAME).enabled, mode === "healthy");
    if (mode === "healthy") {
      assert.equal(error, undefined);
      assert.equal(receipt, null);
      assert.match(harness.finish[0], /^✔ Version /u);
    } else {
      assert.equal(receipt?.phase, "recovery_required");
      assert.equal(receipt.bridge_snapshots[0].state, "paused");
      assert.match(error?.message || "", /Daily imports stay paused until/u);
      assert.equal(harness.finish.length, 0);
      assert.doesNotMatch(output, /Daily imports keep using the existing Windows task\./u);
    }
  });
});

for (const mode of ["interrupted-unreadable", "interrupted-principal", "interrupted-binding", "interrupted-definition"]) {
  test("FIX1 " + mode + " keeps paused custody, with exact enabled control", async t => {
    await interruptedBridgeRestore(t, "interrupted-enabled", ({ error, receipt, readsAfterInterrupt }) => {
      assert.ok(readsAfterInterrupt > 0);
      assert.equal(error, undefined);
      assert.equal(receipt, null);
    });
    await interruptedBridgeRestore(t, mode, ({ harness, output, error, receipt, readsAfterInterrupt }) => {
      assert.ok(readsAfterInterrupt > 0, "the changed or unavailable XML was queried after enable");
      assert.equal(receipt?.phase, "recovery_required");
      assert.equal(receipt.bridge_snapshots[0].state, "paused");
      assert.match(error?.message || "", /Daily imports stay paused until/u);
      assert.deepEqual(harness.finish, []);
      assert.doesNotMatch(output, /Daily imports keep using the existing Windows task/u);
    });
  });
}

test("update repairs opted-in Messages only after reconciliation and lease release", async (t) => {
  const sandbox = mkdtempSync(join(tmpdir(), "update-messages-"));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));
  const manifestPath = join(sandbox, "brain.manifest.json");
  const manifest = manifestFixture();
  manifest.corpora.imessage = { enabled: true };
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const harness = productionHarness(manifestPath);
  let released = false;
  const seen = [];
  await cmdUpdate(manifestPath, {
    ...harness.options,
    platform: "darwin",
    withBrainLifecycleLockWait: async (_options, task) => {
      try { return await task(); } finally { released = true; }
    },
    reportImessageCapture: (proof) => seen.push(proof.status),
    imessageRepair: {
      reserve: () => {
        assert.equal(released, true);
        return { assertOwned() {}, release() {} };
      },
      fence: () => null,
      optedIn: () => true,
      inspect: () => ({ enabled: true, installed: true, loaded: true, exact: true }),
      readWatermark: () => 1,
      run: () => ({ complete: true, highWater: 1, accepted: 0 }),
    },
  });
  assert.deepEqual(seen, ["quiet"]);
});
