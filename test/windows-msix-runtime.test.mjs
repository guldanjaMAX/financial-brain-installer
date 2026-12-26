import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync,
  statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  buildDailyRefreshDefinition, createNativeDailyRefreshAdapter, installDailyRefreshSchedule, removeDailyRefreshSchedule,
  statusDailyRefreshSchedule,
} from "../operations/daily-refresh-scheduler.mjs";
import {
  verifyWindowsRuntime, WINDOWS_UPDATE_PAGE_GUIDANCE, WINDOWS_DAILY_TOOLS_MISSING_EXIT,
} from "../operations/windows-runtime-context.mjs";
import { cliTestEnvironment } from "./helpers/cli-test-environment.mjs";
import { mcpRegistrationDescriptor, refreshOwnerAssistantConnectionsAfterUpdate,
  windowsPublicUpdateCheckpoint } from "../brain.mjs";

const windows = process.platform === "win32";

for (const [label, leaf] of [["spaced", "disposable profile"], ["Unicode", "測試用戶"]]) {
  test(`Windows runtime identity and install guard accept ${label} profile and TEMP paths`, { skip: !windows }, (t) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "runtime-identity-")));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const profile = join(root, leaf);
    const environment = cliTestEnvironment(profile);
    const runtime = join(profile, "fixture runtime.mjs");
    writeFileSync(runtime, "");
    assert.equal(verifyWindowsRuntime([process.execPath, runtime], environment), "verified");
    assert.equal(verifyWindowsRuntime([process.execPath, runtime], {
      ...environment, LOCALAPPDATA: join(profile, "Packages", "fixture"),
    }), "context");
    const invalid = spawnSync(join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File",
        fileURLToPath(new URL("../scripts/invoke-public-npm-install.ps1", import.meta.url)), join(profile, "missing.json")],
      { env: environment, encoding: "utf8", windowsHide: true, timeout: 30_000 });
    assert.equal(invalid.status, 1, invalid.stderr);
    assert.match(invalid.stderr, /PUBLIC_NPM_REFUSED contract_unreadable/u);
    assert.deepEqual(readdirSync(environment.TEMP), []);
  });
}

test("the Windows install guard refuses a native redirected write before npm", { skip: !windows }, (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "update location ")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const subst = join(process.env.SystemRoot, "System32", "subst.exe");
  const drives = spawnSync(subst, [], { encoding: "utf8", windowsHide: true });
  assert.equal(drives.status, 0);
  const drive = ["Z:", "Y:", "X:", "W:"].find(name =>
    !existsSync(`${name}\\`) && !drives.stdout.includes(name));
  assert.ok(drive, "a disposable drive letter must be available");
  assert.equal(spawnSync(subst, [drive, root], { windowsHide: true }).status, 0);
  t.after(() => assert.equal(spawnSync(subst, [drive, "/D"], { windowsHide: true }).status, 0));
  const prefix = join(root, "tools");
  mkdirSync(prefix);
  const shim = join(root, "npm.cmd");
  writeFileSync(shim, "@echo OFF\r\necho fixture-npm-ran\r\n");
  const archive = join(root, "local.tgz");
  writeFileSync(archive, "");
  const contract = join(root, "contract.json");
  const helper = fileURLToPath(new URL("../scripts/invoke-public-npm-install.ps1", import.meta.url));
  const environment = cliTestEnvironment(root);
  const run = path => {
    writeFileSync(contract, JSON.stringify({
      schema: 1, executable: "npm.cmd", expected_command: shim,
      arguments: ["install", "--global", "--ignore-scripts", "--no-audit", "--no-fund", "--prefix", path, archive],
    }));
    return spawnSync(join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", helper, contract], {
        env: { ...environment, PATH: `${root};${environment.PATH}` },
        encoding: "utf8", windowsHide: true, timeout: 30_000,
      });
  };
  const redirected = run(`${drive}\\tools`);
  assert.equal(redirected.status, 1, `${redirected.stderr}\n${redirected.stdout}`);
  assert.match(redirected.stderr, /PUBLIC_NPM_REFUSED redirected_tools/u);
  assert.doesNotMatch(redirected.stdout, /fixture-npm-ran/u);
  const ordinary = run(prefix);
  assert.equal(ordinary.status, 0, ordinary.stderr);
  assert.match(ordinary.stdout, /fixture-npm-ran/u);
  assert.deepEqual(readdirSync(prefix), [], "the same verified handle removes each physical probe");
});

test("Windows update reconnects an owned Claude entry atomically and rechecks the completion receipt", {
  skip: !windows,
}, async (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "Windows update proof ")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const manifestPath = join(home, "fixture manifest.json");
  const version = JSON.parse(readFileSync(new URL("../package.json", import.meta.url))).version;
  const manifest = { client: { slug: "fixture" }, brain: { domain: "fixture.invalid", version } };
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const prior = join(home, "FinancialBrain-v0.4.36", "node_modules", "brain-installer");
  mkdirSync(join(prior, "components"), { recursive: true });
  writeFileSync(join(prior, "package.json"), '{"name":"brain-installer","version":"0.4.36"}');
  const oldServer = join(prior, "components", "brain-mcp.mjs");
  writeFileSync(oldServer, 'throw new Error("prior runtime must never execute");');
  const environment = cliTestEnvironment(home);
  const serverPath = join(environment.LOCALAPPDATA, `FinancialBrain-v${version}`,
    "node_modules", "brain-installer", "components", "brain-mcp.mjs");
  mkdirSync(join(serverPath, ".."), { recursive: true });
  writeFileSync(serverPath, "");
  const desired = mcpRegistrationDescriptor(manifest, manifestPath, { baseUrl: "https://fixture.invalid", serverPath });
  const entry = { type: "stdio", command: desired.command, args: [oldServer], env: desired.env };
  const config = join(home, ".claude.json");
  const setConfig = (entry, project = "") => writeFileSync(config,
    `{"number":9007199254740993,${project}"mcpServers":{"fixture":${JSON.stringify(entry)}}}\n`);
  setConfig(entry);
  const agentOptions = { environment, claudeConfigPath: config, serverPath };
  const dailyOptions = {
    planDailyRefresh: () => ({ identity: { id: "v1-fixture" }, enabled: false, ready: true, sources: [] }),
    schedulerAdapter: { read: () => ({ exists: false }) },
    schedulerOptions: { home },
  };
  const checkpoint = (complete = false) => windowsPublicUpdateCheckpoint(manifestPath,
    { complete, receiptRoot: home, agentOptions, dailyOptions });
  const reconcile = () => refreshOwnerAssistantConnectionsAfterUpdate(manifest, manifestPath, {
    baseUrl: "https://fixture.invalid", reportInfo() {}, reportOk() {}, reportWarning() {},
    agentOptions: {
      ...agentOptions, targets: ["claude-code-mcp"], updateClaudeConfigInPlace: true, quiet: true,
      adminKeyPersistencePlan: () => ({}), readAdminKeyDurably: () => "fixture-admin-key",
      verifyMcpRuntime: () => true, runCommand: () => assert.fail("requires no standalone Claude process"),
    },
  });
  assert.equal(await checkpoint(), false);
  setConfig(entry, `"projects":{${JSON.stringify(home)}:{"mcpServers":{"fixture":{}}}},`);
  const collision = readFileSync(config);
  await assert.rejects(checkpoint(), /WINDOWS_PUBLIC_UPDATE_CHECK/u);
  assert.deepEqual((await reconcile()).failures, ["Claude Code"]);
  assert.deepEqual(readFileSync(config), collision);
  setConfig(entry);
  assert.deepEqual((await reconcile()).wired, ["Claude Code"]);
  assert.match(readFileSync(config, "utf8"), /"number":9007199254740993/u);
  assert.equal(await checkpoint(true), true);
  const receipt = join(home, readdirSync(home).find(name => name.startsWith(".brain-update-")));
  const times = [statSync(config).mtimeMs, statSync(receipt).mtimeMs];
  assert.equal(await checkpoint(), true);
  assert.deepEqual([statSync(config).mtimeMs, statSync(receipt).mtimeMs], times);
  setConfig(entry);
  assert.equal(await checkpoint(), false, "owned stale Code selects repair before a repeat can be accepted");
  await assert.rejects(checkpoint(true), /WINDOWS_PUBLIC_UPDATE_CHECK/u, "completion still requires the exact current binding");
  assert.match(readFileSync(config, "utf8"), /"number":9007199254740993/u);
  assert.equal(statSync(receipt).mtimeMs, times[1]);
});

test("Windows public update requests the first approved daily run once", { skip: !windows }, async t => {
  for (const mode of ["never", "before resume", "since resume", "unknown", "start refused"]) await t.test(mode, async t => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "update-first-daily-")));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const messages = [];
    t.mock.method(console, "log", message => messages.push(message));
    const environment = cliTestEnvironment(home);
    const version = JSON.parse(readFileSync(new URL("../package.json", import.meta.url))).version;
    const manifestPath = join(home, "brain.manifest.json");
    const manifest = { client: { slug: "fixture" }, brain: { domain: "fixture.invalid", version } };
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const serverPath = join(environment.LOCALAPPDATA, `FinancialBrain-v${version}`,
      "node_modules", "brain-installer", "components", "brain-mcp.mjs");
    mkdirSync(join(serverPath, ".."), { recursive: true });
    writeFileSync(serverPath, "");
    const desired = mcpRegistrationDescriptor(manifest, manifestPath,
      { baseUrl: "https://fixture.invalid", serverPath, environment });
    const config = join(home, ".claude.json");
    writeFileSync(config, JSON.stringify({ mcpServers: { fixture: {
      type: "stdio", command: desired.command, args: desired.args, env: desired.env,
    } } }));
    const plan = { identity: { id: "v1-0123456789abcdef01234567", principal: "sid:S-1-5-21-101-202-303-1001" },
      manifest_path: manifestPath, manifest_path_hash: "sha256:path", manifest_content_hash: "sha256:content",
      source_plan_hash: "sha256:source", cron: "0 9 * * *", timezone: "UTC", max_runtime_minutes: 45,
      enabled: true, ready: true, sources: [{ class: "machine-pull", owner: "daily-task", status: "ready" }] };
    const schedulerOptions = { home };
    const definition = buildDailyRefreshDefinition(plan, { ...schedulerOptions, includeOwnerLogon: true });
    const state = { exists: true, owned: true, enabled: true, definition };
    let requests = 0;
    const dailyResumeAt = Date.parse("2026-12-09T17:35:00.000Z");
    const runTimes = { "before resume": "2026-12-09T17:33:57.000Z", "since resume": "2026-12-09T17:35:00.000Z" };
    const last_run_at = runTimes[mode];
    const schedulerAdapter = {
      read: () => state,
      runtime: () => ({ known: mode !== "unknown", fired: Boolean(last_run_at), last_run_at }),
      start(identity, { expected }) {
        requests++;
        assert.equal(identity, plan.identity);
        assert.equal(expected, state);
        if (mode === "start refused") throw new Error("private native error");
      },
    };
    const options = { receiptRoot: home, dailyResumeAt, agentOptions: { environment, claudeConfigPath: config, serverPath },
      dailyOptions: { planDailyRefresh: () => plan, schedulerOptions, schedulerAdapter, existingSchedulerOwners: [] } };
    const checkpoint = (complete = false) => windowsPublicUpdateCheckpoint(manifestPath, { ...options, complete });
    assert.equal(await checkpoint(), false);
    assert.equal(requests, 0, "pre-check cannot start the schedule");
    assert.equal(await checkpoint(true), true);
    assert.equal(requests, ["never", "before resume", "start refused"].includes(mode) ? 1 : 0);
    const first = requests;
    assert.equal(await checkpoint(), true);
    assert.equal(await checkpoint(true), true);
    assert.equal(requests, first, "completion receipt replays cannot start the schedule again");
    assert.equal(messages.some(line => line.includes("did not confirm a daily refresh start")), mode === "start refused");
    assert.doesNotMatch(messages.join("\n"), /private native error/u);
  });
});

test("the actual Windows writer refuses package-private paths before touching update state", { skip: !windows }, (t) => {
  const home = mkdtempSync(join(tmpdir(), "MSIX CLI-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  assert.equal(verifyWindowsRuntime([process.execPath]), "verified");
  assert.equal(verifyWindowsRuntime([join(home, "missing.mjs")]), "tools");
  const cli = fileURLToPath(new URL("../brain.mjs", import.meta.url));
  const child = spawnSync(process.execPath, [cli, "update", join(home, "missing.json")], {
    encoding: "utf8", env: { ...cliTestEnvironment(home), APPDATA: join(home, "Packages", "fixture") },
  });
  assert.equal(child.status, 1);
  assert.equal(child.stdout.trim(), WINDOWS_UPDATE_PAGE_GUIDANCE);
  assert.match(child.stdout, /update page's Windows step.*reviewed helper.*WINDOWS_UPDATE_PAGE_REQUIRED/u);
  assert.equal(child.stderr, "");
});

test("an exact legacy Windows direct task can keep running until it is replaced", (t) => {
  const home = mkdtempSync(join(tmpdir(), "MSIX legacy-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const plan = {
    identity: { id: "v1-0123456789abcdef01234567", principal: "sid:S-1-5-21-100-200-300-1001" },
    manifest_path: String.raw`C:\Fixture\manifest.json`,
    manifest_path_hash: "sha256:path", manifest_content_hash: "sha256:content", source_plan_hash: "sha256:sources",
    cron: "0 8 * * *", timezone: "Etc/UTC", max_runtime_minutes: 5, enabled: true, ready: true, sources: [],
  };
  const options = {
    home, platform: "win32", nodePath: String.raw`C:\Fixture\node.exe`,
    brainPath: String.raw`C:\Fixture\brain.mjs`, runnerPath: String.raw`C:\Fixture\daily-refresh-run.mjs`,
    nodeRealpath: path => path, nodePathExists: () => true, nodePathStat: () => ({ isFile: () => true }),
    nodePathAccess: () => {}, runnerPathUsable: path => path === options.runnerPath,
  };
  const old = buildDailyRefreshDefinition(plan, { ...options, includeOwnerLogon: true, windowsLegacyDirectRunner: true, windowsCatchUp: false });
  assert.equal(old.retry, undefined);
  assert.ok(buildDailyRefreshDefinition(plan, { ...options, includeOwnerLogon: true }).retry.native_contract_valid);
  const adapter = { read: () => ({ exists: true, owned: true, enabled: true, definition: old }) };
  const status = statusDailyRefreshSchedule(plan, { ...options, adapter });
  assert.equal(status.plan_matches_registered_definition, true);
  assert.equal(status.registered_runner_usable, true);
  assert.equal(status.verified, false, "the next reconciliation must install the guarded action");
});

test("Task Scheduler reads and runs the exact Windows daily command and reports missing tools", {
  skip: !windows || process.env.BRAIN_TEST_WINDOWS_TASK_RUN !== "1",
  timeout: 90_000,
}, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "MSIX daily é-"));
  const marker = join(home, "arguments.json");
  const brainPath = join(home, "brain.mjs");
  const runnerPath = join(home, "daily-refresh-run.mjs");
  const sidResult = spawnSync("whoami.exe", ["/user", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true });
  const sid = sidResult.stdout?.match(/"(S-1-\d+(?:-\d+)+)"/u)?.[1];
  assert.equal(sidResult.status, 0);
  assert.ok(sid);
  const identity = { id: "v1-" + randomBytes(16).toString("hex"), principal: `sid:${sid}` };
  const name = `\\MSIX-1202-Daily-${identity.id}`;
  const now = new Date();
  const plan = {
    identity, manifest_path: join(home, "fixture manifest.json"), manifest_path_hash: "sha256:path",
    manifest_content_hash: "sha256:content", source_plan_hash: "sha256:sources",
    cron: `0 ${(now.getHours() + 6) % 24} * * *`, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    max_runtime_minutes: 5, enabled: true, ready: true, sources: [],
  };
  const adapter = createNativeDailyRefreshAdapter({ home, taskSpec: { name: () => name } });
  const options = { home, adapter, brainPath, runnerPath, includeOwnerLogon: false };
  const schtasks = (...args) => spawnSync("schtasks.exe", args, { windowsHide: true, encoding: "utf8" });
  const runTask = async (code, priorRun) => {
    assert.equal(schtasks("/Run", "/TN", name).status, 0);
    for (let attempt = 0; attempt < 20; attempt++) {
      const run = adapter.runtime(identity);
      if (run.last_run_at && run.last_run_at !== priorRun && !run.running && run.exit_code === code) return run;
      await delay(400);
    }
    assert.fail(`Task Scheduler did not report a new run with result ${code}`);
  };
  try {
    writeFileSync(brainPath, "");
    writeFileSync(runnerPath, `import {writeFileSync} from 'node:fs';
writeFileSync(${JSON.stringify(marker)}, JSON.stringify(process.argv.slice(1)));`);
    const installed = installDailyRefreshSchedule(plan, options);
    assert.equal(installed.verified, true);
    const readback = adapter.read(identity);
    assert.equal(readback.definition.native_definition_hash, installed.definition.native_definition_hash);
    t.diagnostic("Native registration and exact action readback verified from an unpackaged process.");
    const first = await runTask(0);
    assert.deepEqual(JSON.parse(readFileSync(marker, "utf8")), [
      runnerPath, "run", plan.manifest_path, "--definition-hash", installed.definition.definition_hash,
    ]);
    t.diagnostic("Task Scheduler executed the readable runner with the exact expected arguments and result 0.");

    renameSync(runnerPath, join(home, "removed.mjs"));
    assert.throws(() => installDailyRefreshSchedule(plan, options), /tools were not found at the scheduled path/u);
    assert.equal(adapter.read(identity).definition.native_definition_hash, readback.definition.native_definition_hash);
    await delay(1100);
    const missing = await runTask(WINDOWS_DAILY_TOOLS_MISSING_EXIT, first.last_run_at);
    const status = statusDailyRefreshSchedule(plan, options);
    assert.equal(status.registered_runner_usable, false);
    assert.equal(status.last_result, "failed");
    assert.match(status.last_error_line, /tools were not found at the scheduled path.*update page's Windows step.*WINDOWS_DAILY_TOOLS_MISSING/u);
    t.diagnostic(`Missing runner refused before registration and reported by Task Scheduler as ${WINDOWS_DAILY_TOOLS_MISSING_EXIT}.`);

    // Reproduce the old native action with the same missing path. Bypass
    // reconciliation only for this disposable control so it can register.
    const legacy = buildDailyRefreshDefinition(plan, { ...options, windowsLegacyDirectRunner: true });
    adapter.install(legacy, { replaceOwned: true, expected: adapter.read(identity) });
    await delay(1100);
    await runTask(1, missing.last_run_at);
    t.diagnostic("The legacy direct action on the identical missing path reproduced native result 1.");
  } finally {
    if (schtasks("/Query", "/TN", name).status === 0) {
      assert.equal(removeDailyRefreshSchedule(plan, options).removed, true);
    }
    assert.notEqual(schtasks("/Query", "/TN", name).status, 0);
    rmSync(home, { recursive: true, force: true });
  }
});
