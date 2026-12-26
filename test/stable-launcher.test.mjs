import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { mcpRegistrationDescriptor, refreshOwnerAssistantConnectionsAfterUpdate } from "../brain.mjs";
import { planDailyRefresh } from "../operations/daily-refresh-plan.mjs";
import { installDailyRefreshSchedule, statusDailyRefreshSchedule } from "../operations/daily-refresh-scheduler.mjs";
import { readStableSelection } from "../operations/stable-launcher.mjs";
import { activateStableRuntime, checkStableRuntimeLauncher } from "../operations/stable-runtime.mjs";

test("stable launcher preflight accepts absent or identical tools without publishing anything", t => {
  const home = mkdtempSync(join(tmpdir(), "brain launcher preflight "));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const runtimeRoot = join(home, "node_modules", "brain-installer");
  const bin = join(home, ".brain", "bin");
  const launcher = join(bin, "brain.mjs");
  const bytes = readFileSync(new URL("../operations/stable-launcher.mjs", import.meta.url));
  const check = () => checkStableRuntimeLauncher({ home, platform: "darwin", runtimeRoot });
  check();
  assert.equal(existsSync(join(home, ".brain")), false);
  mkdirSync(bin, { recursive: true, mode: 0o700 });
  check();
  assert.deepEqual(readdirSync(bin), []);
  writeFileSync(launcher, bytes);
  check();
  linkSync(launcher, join(bin, "other"));
  assert.throws(check, /occupied/);
  rmSync(join(bin, "other"));
  const changed = Buffer.from(bytes);
  changed[0] ^= 1;
  writeFileSync(launcher, changed);
  assert.throws(check, /occupied/);
  checkStableRuntimeLauncher({ home, platform: "darwin", runtimeRoot: home }); // Source checkout.
  assert.deepEqual(readFileSync(launcher), changed);
  assert.deepEqual(readdirSync(bin), ["brain.mjs"]);
});

test("an owned daily task and Claude migrate once, then follow the verified version and its rollback", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "brain stable launch "));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const platform = process.platform === "win32" ? "win32" : "darwin";
  const local = join(home, "AppData", "Local");
  const roaming = join(home, "AppData", "Roaming");
  const environment = { ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: local, APPDATA: roaming,
    CLAUDE_CONFIG_DIR: home, BRAIN_NO_WRANGLER_LOGIN: "1" };
  const manifestPath = join(home, "owner's Brain", "brain.manifest.json");
  mkdirSync(dirname(manifestPath));
  const config = join(home, ".claude.json");
  const projectConfig = join(dirname(manifestPath), ".mcp.json");
  const desktopConfig = platform === "win32"
    ? join(roaming, "Claude", "claude_desktop_config.json")
    : join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json");
  mkdirSync(dirname(desktopConfig), { recursive: true });
  const configs = [config, projectConfig, desktopConfig];
  const baseUrl = "https://stable.example.invalid";
  const versionManifest = version => ({ client: { slug: "stable" }, brain: { domain: "stable.example.invalid", version },
    operations: { daily_refresh: { enabled: true, cron: "15 6 * * *", timezone: "America/Phoenix" } } });
  const principal = platform === "win32" ? "sid:S-1-5-21-123" : "uid:501";
  const plan = (version, manifest = versionManifest(version)) => planDailyRefresh({
    m: manifest, manifestPath, platform, principal, localTimezone: "America/Phoenix", planLoadFn: () => [],
  });
  // The hidden Windows host of the daily job drains its output, so the run leaves its answer in a file.
  const dailyAnswer = join(home, "daily-answer.json");
  const install = (version, reportedVersion = version) => {
    const prefix = platform === "win32" ? join(local, `FinancialBrain-v${version}`) : join(home, `.financial-brain-v${version}`, "lib");
    const root = join(prefix, "node_modules", "brain-installer");
    mkdirSync(join(root, "components"), { recursive: true });
    mkdirSync(join(root, "operations"));
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "brain-installer", version }));
    writeFileSync(join(root, "brain.mjs"), `console.log(${JSON.stringify(reportedVersion)});`);
    writeFileSync(join(root, "components", "brain-mcp.mjs"), `console.log(${JSON.stringify(`MCP ${version}`)});`);
    writeFileSync(join(root, "operations", "daily-refresh-run.mjs"), `import { writeFileSync } from "node:fs";writeFileSync(${JSON.stringify(dailyAnswer)}, JSON.stringify([${JSON.stringify(version)}, ...process.argv.slice(2)]));`);
    const moduleUrl = new URL("../operations/stable-runtime.mjs", import.meta.url).href;
    writeFileSync(join(root, "operations", "stable-runtime.mjs"), `export { rollbackStableRuntime } from ${JSON.stringify(moduleUrl)};`);
    return root;
  };
  const firstRuntime = install("0.4.39");
  const updateRuntime = install("0.4.40");
  const nextRuntime = install("0.4.41");
  const old = mcpRegistrationDescriptor(versionManifest("0.4.39"), manifestPath, {
    baseUrl, serverPath: join(firstRuntime, "components", "brain-mcp.mjs"),
  });
  const entry = { type: old.type, command: old.command, args: old.args, env: old.env };
  const other = { type: "stdio", command: "unrelated", args: [] };
  for (const file of configs) writeFileSync(file, JSON.stringify({ mcpServers: { stable: entry, other } }));
  const launch = (args, command = process.execPath, windowsVerbatimArguments = false) => {
    const result = spawnSync(command, args, { encoding: "utf8", env: environment, timeout: 15_000, windowsHide: true,
      ...(windowsVerbatimArguments ? { windowsVerbatimArguments, argv0: `"${command}"` } : {}),
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const wire = async version => refreshOwnerAssistantConnectionsAfterUpdate(versionManifest(version), manifestPath, {
    baseUrl,
    agentOptions: {
      environment, platform, updateClaudeConfigInPlace: true, targets: ["claude-code-mcp"],
      adminKeyPersistencePlan: () => null, readAdminKeyDurably: () => "synthetic-only",
      verifyMcpRuntime: desired => launch(desired.args, desired.command) === `MCP ${version}`,
      runCommand: () => assert.fail("the existing configuration should be reconciled in place"),
    },
    reportOk() {}, reportInfo() {}, reportWarning() {},
  });
  let state;
  let installs = 0;
  const adapter = {
    read() { return state; },
    install(definition) { installs++; state = { exists: true, enabled: true, owned: true, definition }; },
    setEnabled(_identity, enabled) { state = { ...state, enabled }; },
  };
  const schedulerOptions = { platform, home, nodePath: process.execPath, adapter };
  const priorSchedule = installDailyRefreshSchedule(await plan("0.4.39"), {
    ...schedulerOptions, brainPath: join(firstRuntime, "brain.mjs"),
    runnerPath: join(firstRuntime, "operations", "daily-refresh-run.mjs"),
  });
  const select = runtimeRoot => activateStableRuntime({ environment, platform, runtimeRoot });
  rmSync(firstRuntime, { recursive: true, force: true });
  const launcher = select(updateRuntime);
  assert.equal(launcher, join(home, ".brain", "bin", "brain.mjs"));
  assert.equal(launch([launcher, "--version"]), "0.4.40");
  assert.deepEqual((await wire("0.4.40")).wired, ["Claude Code", "Claude Desktop"]);
  const migrated = installDailyRefreshSchedule(await plan("0.4.40"), schedulerOptions);
  assert.notEqual(migrated.definition.runner_path, priorSchedule.definition.runner_path);
  assert.equal(migrated.definition.runner_path, launcher);
  assert.equal(installs, 2);
  const configBytes = configs.map(path => readFileSync(path));
  for (const bytes of configBytes) {
    assert.deepEqual(JSON.parse(bytes).mcpServers.stable.args, [launcher]);
    assert.deepEqual(JSON.parse(bytes).mcpServers.other, other);
  }
  const launchBytes = readFileSync(launcher);
  const text = state.definition.serialized;
  const dailyArgs = [launcher, "run", manifestPath, "--definition-hash", migrated.definition.definition_hash];
  const action = migrated.definition.native_contract;
  const runDaily = () => {
    rmSync(dailyAnswer, { force: true });
    if (platform === "win32") launch([action.arguments], action.command, true); else launch(action.arguments.slice(1), action.arguments[0]);
    return JSON.parse(readFileSync(dailyAnswer, "utf8"));
  };
  const current = () => readStableSelection(dirname(launcher));
  const firstSelection = current();

  assert.throws(() => select(install("0.4.42", "0.0.0")), /did not start at the expected version/u);
  const invalidMcp = install("0.4.43");
  writeFileSync(join(invalidMcp, "components", "brain-mcp.mjs"), "this cannot parse {");
  assert.throws(() => select(invalidMcp), /a staged Brain entry could not be parsed/u);
  assert.deepEqual(current(), firstSelection);
  assert.equal(launch([launcher]), "MCP 0.4.40");
  assert.deepEqual(runDaily(), ["0.4.40", ...dailyArgs.slice(1)]);
  assert.equal(select(nextRuntime), launcher);
  rmSync(updateRuntime, { recursive: true, force: true });
  rmSync(nextRuntime, { recursive: true, force: true });
  assert.deepEqual((await wire("0.4.41")).wired, ["Claude Code", "Claude Desktop"]);
  assert.equal(installDailyRefreshSchedule(await plan("0.4.41"), schedulerOptions).changed, false);
  assert.equal(statusDailyRefreshSchedule(await plan("0.4.41"), schedulerOptions).verified, true);
  assert.equal(state.definition.serialized, text);
  assert.equal(installs, 2);
  assert.deepEqual(configs.map(path => readFileSync(path)), configBytes);
  assert.deepEqual(readFileSync(launcher), launchBytes);
  assert.equal(launch([launcher]), "MCP 0.4.41");
  assert.deepEqual(runDaily(), ["0.4.41", ...dailyArgs.slice(1)]);
  assert.notEqual(installDailyRefreshSchedule(await plan("0.4.41", {
    ...versionManifest("0.4.41"), operations: { daily_refresh: { enabled: true, cron: "0 7 * * *", timezone: "America/Phoenix" } },
  }), schedulerOptions).definition.definition_hash, migrated.definition.definition_hash);
  assert.equal(current().previous, firstSelection.current);
  launch([launcher, "--rollback"]);
  assert.equal(current().current, firstSelection.current);
  assert.equal(launch([launcher, "--version"]), "0.4.40");
  assert.equal(launch([launcher]), "MCP 0.4.40");
  assert.deepEqual(runDaily(), ["0.4.40", ...dailyArgs.slice(1)]);
  assert.deepEqual(configs.map(path => readFileSync(path)), configBytes);
});
