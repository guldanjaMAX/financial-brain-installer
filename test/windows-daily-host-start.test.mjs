// The Windows daily starts through a hidden host, so a fault before Node starts
// is silent: no window, no log, no message.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildDailyRefreshDefinition } from "../operations/daily-refresh-scheduler.mjs";

const windows = { skip: process.platform !== "win32" };
const NODE_RAN = 17;

/** Start the task's own action, with a runner that only reports that it ran. */
function start(t, temp = "Temp", change = args => args) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "daily host start ")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const runnerPath = join(home, "runner.mjs"), TEMP = join(home, temp);
  writeFileSync(runnerPath, `process.exitCode = ${NODE_RAN};`);
  mkdirSync(TEMP);
  const task = buildDailyRefreshDefinition({ identity: { id: "v1-0123456789abcdef", principal: "sid:S-1-5-21-101-202-303-1001" },
    manifest_path: join(home, "brain.manifest.json"), manifest_path_hash: "sha256:path", manifest_content_hash: "sha256:content",
    source_plan_hash: "sha256:sources", cron: "0 9 * * *", timezone: "UTC", max_runtime_minutes: 45 },
  { platform: "win32", nodePath: process.execPath, runnerPath, home });
  const { command, arguments: args } = task.native_contract;
  const child = spawnSync(command, [change(args, home)], { windowsVerbatimArguments: true, windowsHide: true, stdio: "ignore",
    env: { SystemRoot: process.env.SystemRoot, USERPROFILE: home, TEMP, TMP: TEMP }, timeout: 60_000 });
  assert.ifError(child.error);
  return child.status;
}

// The parent watch compiles a small helper below TEMP. That is an extra, and
// must never be the reason that the daily does not run.
for (const temp of ["Temp", "Иван 田中"]) test(`the daily starts with the TEMP folder ${temp}`, windows, t => {
  assert.equal(start(t, temp), NODE_RAN);
});

test("the daily starts when an editor has taken over .js files", windows, t => {
  // Then WScript finds no engine for the extension. A copy of the host with an
  // unknown extension shows the same without changing this computer's settings.
  assert.equal(start(t, "Temp", (args, home) => {
    const host = args.match(/"([^"]+daily-refresh-host\.js)" "/)[1], taken = join(home, "daily-refresh-host.taken");
    copyFileSync(host, taken);
    return args.replace(host, () => taken);
  }), NODE_RAN);
});
