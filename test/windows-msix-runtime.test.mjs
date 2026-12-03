import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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

const windows = process.platform === "win32";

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
    identity: { id: "v1-fixture", principal: "sid:S-1-5-21-100-200-300-1001" },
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
  const old = buildDailyRefreshDefinition(plan, { ...options, includeOwnerLogon: true, windowsLegacyDirectRunner: true });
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
