import { CURRENT_VERSION } from "./helpers/package-version.mjs";
// The installed package registers the Windows daily task. The task then starts
// the launcher's own copy of the same tools, from another folder. Both copies
// must recognize the registered action, or every scheduled run refuses to start.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as installed from "../operations/daily-refresh-scheduler.mjs";
import { saveRecoveryCode } from "../operations/private-update-swap.mjs";
import { activateStableRuntime, stableLauncherTarget } from "../operations/stable-runtime.mjs";

test("the launcher's copy recognizes the daily task that the installed package registered", { skip: process.platform !== "win32" }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "daily host copy ")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const plan = { identity: { id: "v1-0123456789abcdef", principal: "sid:S-1-5-21-101-202-303-1001" },
    manifest_path: join(home, "brain.manifest.json"), manifest_path_hash: "sha256:path",
    manifest_content_hash: "sha256:content", source_plan_hash: "sha256:sources", cron: "0 9 * * *",
    timezone: "UTC", max_runtime_minutes: 45, enabled: true, ready: true, sources: [] };
  // A minimal installed package publishes the launcher the way an update does.
  const root = join(home, "node_modules", "brain-installer");
  for (const [file, text] of [["package.json", JSON.stringify({ name: "brain-installer", version: CURRENT_VERSION })],
    ["brain.mjs", `console.log(${JSON.stringify(CURRENT_VERSION)});`], ["components/brain-mcp.mjs", ""], ["operations/daily-refresh-run.mjs", ""],
    ["operations/daily-refresh-host.js", readFileSync(new URL("../operations/daily-refresh-host.js", import.meta.url))]]) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  const options = { platform: "win32", home, environment: { ...process.env, HOME: home, USERPROFILE: home } };
  const launcher = activateStableRuntime({ ...options, runtimeRoot: root });
  // The same scheduler code a second time, at another path.
  const copy = join(home, "release copy");
  saveRecoveryCode(copy, [fileURLToPath(new URL("../operations/daily-refresh-scheduler.mjs", import.meta.url))]);
  const started = await import(pathToFileURL(join(copy, "operations", "daily-refresh-scheduler.mjs")).href);

  let task = null;
  const adapter = { read: () => task, install: definition => { task = { exists: true, owned: true, enabled: true, definition }; } };
  const schedule = { ...options, adapter, nodePath: process.execPath };
  installed.installDailyRefreshSchedule(plan, schedule);
  for (const [name, tools] of [["installed package", installed], ["launcher's copy", started]]) {
    const status = tools.statusDailyRefreshSchedule(plan, schedule);
    assert.equal(status.registered_node_usable, true, `${name} finds the registered Node`);
    assert.equal(status.plan_matches_registered_definition, true, `${name} accepts the registered task`);
    assert.equal(status.verified, true, name);
    assert.equal(status.attention, null, name);
  }
  // The task starts a script that stays when the package folder moves.
  const host = task.definition.native_contract.arguments.match(/"([^"]+daily-refresh-host\.js)" "/)[1];
  assert.equal(host, join(dirname(stableLauncherTarget(launcher, "daily")), "daily-refresh-host.js"));
  assert.deepEqual(readFileSync(host), readFileSync(new URL("../operations/daily-refresh-host.js", import.meta.url)));
  // WScript says nothing when its script is gone, so the status must.
  rmSync(host);
  assert.match(installed.statusDailyRefreshSchedule(plan, schedule).attention, /WINDOWS_DAILY_TOOLS_MISSING/);
  // Reinstall the packaged bytes in the selected release before verifying it again.
  writeFileSync(host, readFileSync(join(root, "operations", "daily-refresh-host.js")));
  activateStableRuntime({ ...options, runtimeRoot: root });
  assert.equal(installed.statusDailyRefreshSchedule(plan, schedule).attention, null, "restoring the selected release makes the host usable again");
});
