// macOS 27 answers "3: No such process" when launchd is asked to stop a job that is not loaded.
// The daily job's file was there and enabled, but not loaded: `brain update` stopped, and could not undo.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { cmdUpdate } from "../brain.mjs";
import { buildDailyRefreshDefinition, createNativeDailyRefreshAdapter, installDailyRefreshSchedule,
  pauseDailyRefreshSchedule, reconcileDailyRefreshSchedule, restoreDailyRefreshSchedule,
} from "../operations/daily-refresh-scheduler.mjs";
import { isolatedUpdateSchedulerOptions, memoryRecoveryScheduler } from "./fixtures/isolated-update-schedulers.mjs";
import { modelSwitchFixture, updateAdapters } from "./fixtures/legacy-model-switch.mjs";

const identity = { id: "v1-0123456789abcdef", principal: "uid:501" };
const label = `com.financialbrain.daily.${identity.id}`;
const release = (name) => ({ platform: "darwin", nodePath: process.execPath,
  brainPath: join(tmpdir(), name, "brain.mjs"), runnerPath: join(tmpdir(), name, "daily-refresh-run.mjs"),
  runnerPathUsable: () => true });
const planFor = (home) => ({ schema_version: 1, identity, manifest_path: join(home, "brain.manifest.json"),
  manifest_path_hash: "sha256:path", manifest_content_hash: "sha256:content", source_plan_hash: "sha256:sources",
  platform: "darwin", cron: "0 9 * * *", timezone: "UTC", timezone_matches_machine: true, max_runtime_minutes: 45,
  enabled: true, ready: true, unsupported_sources: 0, sources: [{ key: "google_drive", class: "machine-pull",
    owner: "daily-task", status: "ready", enabled: true, run_key: "google_drive", source_names: ["drive"] }] });

/** Stands in for launchd. It keeps the definition it read at bootstrap, so a test sees WHICH job is loaded. */
function launchd(home, { file, live = null, disabled = false, bootout = null } = {}) {
  const agents = join(home, "Library", "LaunchAgents");
  mkdirSync(agents, { recursive: true });
  const path = join(agents, `${label}.plist`);
  writeFileSync(path, file);
  const mac = { path, live, disabled, changes: [], file: () => readFileSync(path, "utf8") };
  mac.spawn = (_command, [verb, , source]) => {
    if (verb === "print") {
      if (mac.live === null) return { status: 113, stdout: "", stderr: `Could not find service "${label}" in domain for user gui: 501` };
      const words = [...mac.live.match(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/u)[1].matchAll(/<string>(.*?)<\/string>/gu)].map(([, word]) => word);
      return { status: 0, stdout: `gui/501/${label} = {\n\tstate = not running\n\tprogram = ${words[0]}\n\targuments = {\n${words.map(word => `\t\t${word}`).join("\n")}\n\t}\n}\n` };
    }
    if (verb === "print-disabled") return { status: 0, stdout: `\tdisabled services = {\n\t\t"${label}" => ${mac.disabled ? "disabled" : "enabled"}\n\t}\n` };
    mac.changes.push(verb);
    if (verb === "bootout") {
      if (bootout) return bootout;
      if (mac.live === null) return { status: 3, stdout: "", stderr: "Boot-out failed: 3: No such process" };
      mac.live = null;
    } else if (verb === "bootstrap") {
      if (mac.disabled || mac.live !== null) return { status: 5, stdout: "", stderr: "Bootstrap failed: 5: Input/output error" };
      mac.live = readFileSync(source, "utf8");
    } else mac.disabled = verb === "disable";
    return { status: 0, stdout: "" };
  };
  mac.adapter = createNativeDailyRefreshAdapter({ platform: "darwin", home, uid: 501, spawn: mac.spawn });
  return mac;
}

function fixture(t, options = {}) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "mac-not-loaded-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const plan = planFor(home);
  const old = buildDailyRefreshDefinition(plan, release("old")).serialized;
  return { home, plan, old, mac: launchd(home, { file: old, ...options }) };
}

test("a daily job that is not loaded can be paused; a finished update loads it with its new definition", (t) => {
  const { plan, old, mac } = fixture(t);
  assert.equal(mac.adapter.read(identity).loaded, false);
  const snapshot = pauseDailyRefreshSchedule(plan, { ...release("old"), adapter: mac.adapter });
  assert.equal(snapshot.enabled, true, "the owner's choice was on, and is remembered as on");
  assert.equal(mac.disabled, true, "no new sign-in starts the job during the update");
  const done = installDailyRefreshSchedule(plan, { ...release("new"), adapter: mac.adapter });
  assert.equal(done.verified, true);
  assert.notEqual(mac.file(), old);
  assert.equal(mac.live, mac.file(), "launchd runs exactly the new definition");
  assert.equal(mac.disabled, false);
});

test("after a failed update the job that was not loaded is loaded with its own definition", (t) => {
  const { plan, old, mac } = fixture(t);
  const snapshot = pauseDailyRefreshSchedule(plan, { ...release("old"), adapter: mac.adapter });
  assert.equal(restoreDailyRefreshSchedule(snapshot, { adapter: mac.adapter }).verified, true);
  assert.equal(mac.file(), old);
  assert.equal(mac.live, old);
  assert.equal(mac.disabled, false);
});

test("an update that stops before the pause also leaves the job loaded", (t) => {
  const { old, mac } = fixture(t);
  const state = mac.adapter.read(identity);
  const snapshot = { identity, exists: true, enabled: state.enabled, definition: state.definition };
  assert.equal(restoreDailyRefreshSchedule(snapshot, { adapter: mac.adapter }).verified, true);
  assert.equal(mac.live, old);
  mac.changes.length = 0;
  assert.equal(restoreDailyRefreshSchedule(snapshot, { adapter: mac.adapter }).verified, true);
  assert.deepEqual(mac.changes, [], "a loaded job is left alone");
});

test("a daily job that is switched off gets the new definition and stays off", (t) => {
  const { plan, old, mac } = fixture(t, { disabled: true });
  const done = reconcileDailyRefreshSchedule(plan, { ...release("new"), adapter: mac.adapter, enabled: false });
  assert.equal(done.verified, true);
  assert.notEqual(mac.file(), old);
  assert.equal(mac.live, null);
  assert.equal(mac.disabled, true);
  assert.equal(mac.changes.includes("bootstrap"), false);
});

test("a job of someone else under this name is still refused and not touched", (t) => {
  const { plan, old, mac } = fixture(t);
  const snapshot = { identity, exists: true, enabled: true, definition: mac.adapter.read(identity).definition };
  const other = old.replace(/financial-brain-daily-refresh[^<]*?(?=\s*-->)/u, "someone-else");
  assert.notEqual(other, old);
  writeFileSync(mac.path, other);
  assert.throws(() => pauseDailyRefreshSchedule(plan, { ...release("old"), adapter: mac.adapter }), /foreign schedule/u);
  assert.throws(() => restoreDailyRefreshSchedule(snapshot, { adapter: mac.adapter }), /foreign schedule/u);
  assert.throws(() => mac.adapter.setEnabled(identity, false), /foreign schedule/u);
  assert.deepEqual(mac.changes, []);
  assert.equal(mac.file(), other);
});

test("another program loaded under this name is not called ours", (t) => {
  const { old, mac } = fixture(t);
  const state = mac.adapter.read(identity);
  mac.live = old.replace("daily-refresh-run.mjs", "something-else.mjs");
  const live = mac.live;
  assert.throws(() => restoreDailyRefreshSchedule({ identity, exists: true, enabled: true, definition: state.definition },
    { adapter: mac.adapter }), /exact readback failed/u);
  assert.equal(mac.live, live);
  assert.deepEqual(mac.changes, []);
});

test("any other answer of launchd still stops the update", (t) => {
  for (const status of [5, 9, 36, 150]) {
    const { plan, old, mac } = fixture(t, { bootout: { status, stdout: "", stderr: "Boot-out failed" } });
    mac.live = old;
    assert.throws(() => pauseDailyRefreshSchedule(plan, { ...release("old"), adapter: mac.adapter }), /could not pause/u);
    assert.equal(mac.live, old);
    assert.equal(mac.disabled, false);
  }
});

for (const fails of [false, true]) {
  test(`brain update with a daily job that is not loaded: ${fails ? "a failed update" : "a finished update"}`, async (t) => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "mac-update-")));
    const f = modelSwitchFixture(root);
    t.after(() => { f.db.close(); rmSync(root, { recursive: true, force: true }); });
    const plan = { ...planFor(root), manifest_path: f.manifestPath };
    const old = buildDailyRefreshDefinition(plan, release("old")).serialized;
    const mac = launchd(root, { file: old });
    const run = updateAdapters(f);
    if (fails) run.options.upgradeOptions.resolveAccount = async () => { throw new Error("the account could not be read"); };
    const priorFetch = globalThis.fetch, priorLog = console.log, priorToken = process.env.CLOUDFLARE_API_TOKEN;
    process.env.CLOUDFLARE_API_TOKEN = ["fixture", "control"].join("-");
    globalThis.fetch = run.fetchImpl;
    console.log = (...values) => run.lines.push(values.map(String).join(" "));
    let error = null;
    try {
      await cmdUpdate(f.manifestPath, { ...run.options,
        dailyRefreshOptions: isolatedUpdateSchedulerOptions(root, { platform: "darwin", principal: identity.principal,
          localTimezone: "UTC", existingSchedulerOwners: [], syncSourceExpectations: false,
          // A Mac has no Windows file rights to set.
          recoverySchedulerOptions: { ...memoryRecoveryScheduler(), restrictDirectory() {} },
          planDailyRefresh: async () => plan, schedulerAdapter: mac.adapter, schedulerOptions: { ...release("new"), home: root } }) });
    } catch (caught) { error = caught; } finally {
      globalThis.fetch = priorFetch; console.log = priorLog;
      if (priorToken === undefined) delete process.env.CLOUDFLARE_API_TOKEN; else process.env.CLOUDFLARE_API_TOKEN = priorToken;
    }
    if (fails) {
      assert.match(error?.message ?? "", /the account could not be read/u);
      assert.doesNotMatch(error.message, /could not be restored|launchd could not/u);
      assert.equal(run.uploads.length, 0);
      assert.equal(mac.file(), old);
    } else {
      assert.equal(error, null, error?.message);
      assert.equal(run.uploads.length, 2);
      assert.notEqual(mac.file(), old);
    }
    assert.ok(mac.changes.includes("disable"), "the update really paused the job");
    assert.equal(mac.live, mac.file(), "launchd runs exactly the saved definition");
    assert.equal(mac.disabled, false);
  });
}
