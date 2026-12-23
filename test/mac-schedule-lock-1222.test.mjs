// A Mac update that is killed while it pauses the daily job must not block later updates.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildDailyRefreshDefinition, createNativeDailyRefreshAdapter } from "../operations/daily-refresh-scheduler.mjs";

const identity = { id: "v1-0123456789abcdef", principal: "uid:501" };
const plan = { identity, manifest_path: "/fixtures/brain.manifest.json", manifest_path_hash: "sha256:path",
  manifest_content_hash: "sha256:content", source_plan_hash: "sha256:sources", cron: "0 9 * * *",
  timezone: "UTC", max_runtime_minutes: 45, enabled: true, ready: true, sources: [] };

function fixture(t) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "mac-lock-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const agents = join(home, "Library", "LaunchAgents");
  mkdirSync(agents, { recursive: true });
  writeFileSync(join(agents, `com.financialbrain.daily.${identity.id}.plist`), buildDailyRefreshDefinition(plan, {
    platform: "darwin", nodePath: "/runtime/node", brainPath: "/runtime/brain.mjs",
    runnerPath: "/runtime/operations/daily-refresh-run.mjs" }).serialized);
  let loaded = true, disabled = false;
  const mac = { home, lock: join(home, ".brain", "schedule-mutations", `${identity.id}.lock`), onBootout() {} };
  // Stands in for launchctl.
  mac.adapter = createNativeDailyRefreshAdapter({ platform: "darwin", home, uid: 501, spawn: (_command, [verb]) => {
    if (verb === "print") return { status: loaded ? 0 : 113, stdout: "" };
    if (verb === "print-disabled") return { status: 0, stdout: disabled ? `"com.financialbrain.daily.${identity.id}" => true` : "" };
    if (verb === "bootout") { mac.onBootout(); loaded = false; }
    if (verb === "bootstrap") loaded = true;
    if (verb === "disable" || verb === "enable") disabled = verb === "disable";
    return { status: 0, stdout: "" };
  } });
  return mac;
}

test("launchd kills the daily job that pauses itself; the next update can still pause and restore it", (t) => {
  const mac = fixture(t);
  const daily = spawnSync(process.execPath, ["--input-type=module", "--eval", `
    import { createNativeDailyRefreshAdapter } from ${JSON.stringify(new URL("../operations/daily-refresh-scheduler.mjs", import.meta.url).href)};
    const spawn = (_command, [verb]) => {
      if (verb === "bootout") { console.log("asked launchd to stop this very job"); process.kill(process.pid, "SIGKILL"); }
      return { status: 0, stdout: "" };
    };
    createNativeDailyRefreshAdapter({ platform: "darwin", home: ${JSON.stringify(mac.home)}, uid: 501, spawn })
      .setEnabled(${JSON.stringify(identity)}, false);
    console.log("survived");`], { encoding: "utf8" });
  assert.match(daily.stdout, /asked launchd to stop this very job/, daily.stderr);
  assert.doesNotMatch(daily.stdout, /survived/);

  mac.adapter.setEnabled(identity, false);
  assert.equal(mac.adapter.read(identity).enabled, false);
  mac.adapter.setEnabled(identity, true);
  assert.equal(mac.adapter.read(identity).enabled, true);
  assert.equal(existsSync(mac.lock), false);
});

test("an empty lock folder from an older version blocks for ten minutes, not for ever", (t) => {
  const mac = fixture(t);
  const clock = new Date("2026-12-22T01:00:00Z");
  t.mock.method(Date, "now", () => clock.getTime());
  mkdirSync(mac.lock, { recursive: true });
  utimesSync(mac.lock, clock, clock);
  assert.throws(() => mac.adapter.setEnabled(identity, false), /already being changed/);
  const old = new Date(Date.now() - 11 * 60_000);
  utimesSync(mac.lock, old, old);
  mac.adapter.setEnabled(identity, false);
  assert.equal(mac.adapter.read(identity).enabled, false);
});

test("a running change is never interrupted, however old its folder looks", (t) => {
  const mac = fixture(t);
  let refused = 0;
  mac.onBootout = () => {
    const old = new Date("2026-12-22T00:00:00Z");
    utimesSync(mac.lock, old, old);
    assert.throws(() => mac.adapter.setEnabled(identity, true), /already being changed/);
    refused++;
  };
  mac.adapter.setEnabled(identity, false);
  assert.equal(refused, 1);
  assert.equal(mac.adapter.read(identity).enabled, false);
});
