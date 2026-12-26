import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { acquireBrainLifecycleLock } from "../operations/brain-lifecycle-lock.mjs";
import { dailyRefreshIdentity } from "../operations/daily-refresh-plan.mjs";
import { runDailyRefreshCli } from "../operations/daily-refresh-run.mjs";
import { buildDailyRefreshDefinition, installDailyRefreshSchedule } from "../operations/daily-refresh-scheduler.mjs";
import { buildMailRefreshTask, ensureMailRefreshSchedule, removeMailRefreshSchedule, runMailRefresh } from "../operations/mail-refresh.mjs";
import { sourceProgress } from "../operations/source-progress-policy.mjs";
import { cmdScheduleAllConfigured } from "../brain.mjs";
import { fixture } from "./helpers/gmail-batch-fixture.mjs";
import { isolatedLifecycleOptions } from "./fixtures/isolated-update-schedulers.mjs";

const sid = "S-1-5-21-101-202-303-1001";
const MINUTE = 60_000;
const start = new Date(2026, 11, 24, 9, 0, 0).getTime();

// No calls to the machine's scheduler, even on Windows. Store the actual
// UTF-16 XML supplied to /Create and return it through the production reader.
function scheduler() {
  const tasks = new Map(), changes = [];
  const fake = { tasks, changes, running: false, damage: false };
  fake.spawn = (program, args, options) => {
    assert.equal(options.windowsHide, true);
    if (/whoami\.exe$/i.test(program)) return { status: 0, stdout: '"fixture\\owner","' + sid + '"' };
    if (/powershell\.exe$/i.test(program)) return { status: 0, stdout: JSON.stringify({ known: true, running: fake.running, exit_code: 0 }) };
    assert.match(program, /schtasks(?:\.exe)?$/i);
    const name = args[args.indexOf("/TN") + 1];
    if (args[0] === "/Query") {
      if (args.includes("/FO")) return { status: 0, stdout: ['\\Unrelated', ...tasks.keys()].map(n => '"' + n + '","N/A","Ready"\r\n').join("") };
      return tasks.has(name) ? { status: 0, stdout: Buffer.from(tasks.get(name), "utf16le") } :
        { status: 1, stderr: "ERROR: The system cannot find the file specified.\r\n" };
    }
    changes.push(args[0]);
    if (args[0] === "/Delete") tasks.delete(name);
    else {
      assert.equal(args[0], "/Create");
      const xml = readFileSync(args[args.indexOf("/XML") + 1], "utf16le");
      assert.ok(xml.startsWith("\ufeff"));
      tasks.set(name, fake.damage ? xml.replace("PT30M", "PT31M") : xml);
    }
    return { status: 0 };
  };
  return fake;
}

const mailbox = run => fixture(async f => {
  const home = join(dirname(f.manifestPath), "owner's & tools");
  mkdirSync(home);
  const clock = { ms: start };
  const fake = scheduler();
  const lifecycle = isolatedLifecycleOptions(home);
  const manifest = { ...f.manifest, operations: { daily_refresh: { enabled: true, cron: "0 9 * * *", max_runtime_minutes: 120 } } };
  const save = () => writeFileSync(f.manifestPath, JSON.stringify(manifest));
  save();
  const identity = dailyRefreshIdentity(manifest, "sid:" + sid);
  const gmail = { key: "gmail", run_key: "gmail", class: "machine-pull", owner: "daily-task", status: "ready", source_names: ["gmail"] };
  const plan = { identity, ready: true, enabled: true, manifest_path: f.manifestPath, cron: "0 9 * * *", timezone: "UTC",
    manifest_path_hash: "path", manifest_content_hash: "content", source_plan_hash: "plan", max_runtime_minutes: 120, sources: [gmail] };
  const options = { home, platform: "win32", environment: { SystemRoot: "C:\\Windows", USERNAME: "fixture" }, windowsSid: sid, nodePath: process.execPath, spawn: fake.spawn,
    windowsScriptHostDisabled: () => false, now: () => clock.ms, sleep: async ms => { clock.ms += ms; },
    lockOptions: lifecycle, readTransaction: () => null,
    brainModule: { cmdIngestRemote: async (_m, path, flags, turn) => {
      assert.equal(path, f.manifestPath);
      assert.equal(turn.recentOnly, true);
      assert.ok(turn.ingestDeadlineAt - clock.ms <= 5 * MINUTE);
      turn.assertOwned();
      f.options = { ...turn, ingestNowMs: () => clock.ms };
      const { error, result } = await f.once(flags);
      assert.ifError(error);
      return result;
    } } };
  f.setState({ ...f.state(), done: { "gmail:known": "revision" } });
  f.messagePage = () => ({ ids: ["arrival", "known"], nextPageToken: null });
  const build = () => buildMailRefreshTask(manifest, f.manifestPath, options);
  const ensure = () => ensureMailRefreshSchedule(f.manifestPath, plan, options).state;
  const mail = over => runMailRefresh(f.manifestPath, { ...options, expectedHash: build().definition_hash, ...over });
  await run({ f, home, manifest, save, plan, clock, options, fake, build, ensure, mail });
});

test("a verified Windows daily install or update restores just one hidden, owner-only half-hour task", () => mailbox(async x => {
  const { f, plan, options, fake, build, ensure } = x;
  const installed = installDailyRefreshSchedule(plan, options);
  assert.equal(installed.verified, true);
  const task = build(), name = task.name;
  assert.match(name, /^\\Financial Brain\\Mail v1-[a-f0-9]+$/u);
  assert.ok(fake.tasks.has(name));
  assert.deepEqual(task.minutes, [15, 45]);
  assert.equal(task.native_contract.repetition_interval, "PT30M");
  assert.equal(task.native_contract.repetition_duration, "P1D");
  assert.equal(task.native_contract.logon_trigger.user_id, sid);
  assert.match(task.native_contract.wake_trigger.subscription, /Power-Troubleshooter/);
  assert.equal(task.native_contract.wake_to_run, false);
  assert.equal(task.native_contract.multiple_instances_policy, "IgnoreNew");
  assert.equal(task.native_contract.start_when_available, true);
  assert.equal(task.native_contract.run_level, "LeastPrivilege");
  assert.equal(task.native_contract.execution_time_limit, "PT8M");
  assert.match(task.native_contract.command, /\\wscript\.exe$/iu);
  assert.match(task.native_contract.arguments, /-WindowStyle Hidden/);
  assert.match(task.native_contract.arguments, /--mail-definition-hash/);
  fake.changes.length = 0;
  assert.equal(ensure(), "unchanged");
  assert.deepEqual(fake.changes, []);
  fake.tasks.delete(name);
  assert.equal(installDailyRefreshSchedule(plan, options).changed, false);
  assert.equal(fake.tasks.has(name), true, "an update repairs even when the daily was current");
  const original = fake.tasks.get(name);
  fake.tasks.set(name, original.replace("PT30M", "PT12M"));
  fake.running = true;
  assert.equal(ensure(), "running");
  fake.running = false;
  assert.equal(ensure(), "installed");
  fake.tasks.set(name, original.replace("<Enabled>true</Enabled><Hidden>", "<Enabled>false</Enabled><Hidden>"));
  assert.equal(ensure(), "disabled");
  fake.tasks.set(name, original.replace("financial-brain-mail-refresh-v1", "other-owner"));
  assert.equal(ensure(), "foreign");
  assert.equal(removeMailRefreshSchedule(plan.identity, options).state, "foreign");
  fake.tasks.set(name, original);
  await cmdScheduleAllConfigured(f.manifestPath, "remove", { platform: "win32", lifecycleLockHeld: true, quiet: true,
    syncSourceExpectations: false, planDailyRefresh: async () => plan, schedulerOptions: options, readSourceInventory: async () => ({ sources: [] }) });
  assert.equal(fake.tasks.has(name), false);
}));

test("no task for missing, held, cloud or switched-off Gmail and no false success for damaged readback", () => mailbox(async x => {
  for (const state of ["no gmail", "held", "cloud", "daily off"]) {
    x.manifest.corpora.gmail.enabled = state !== "no gmail";
    x.manifest.operations.cloud_google_enabled = state === "cloud";
    x.manifest.operations.daily_refresh.enabled = state !== "daily off";
    x.manifest.operations.daily_refresh.sources = { gmail: { state: state === "held" ? "held" : "selected" } };
    x.save();
    assert.equal(x.ensure(), "absent");
    assert.equal(x.fake.tasks.size, 0);
  }
  x.manifest.operations.daily_refresh.enabled = true;
  x.save();
  x.fake.damage = true;
  assert.equal(x.ensure(), "failed");
}));

test("mail starts with the newest message within 35 minutes, yields and keeps the history cursor", () => mailbox(async x => {
  const { f, clock, options, mail, ensure } = x;
  assert.equal(ensure(), "installed");
  clock.ms += 45 * MINUTE;
  const arrived = start + 15 * MINUTE + 1;
  const lock = acquireBrainLifecycleLock({ ...options.lockOptions, operation: "daily-refresh", manifestPath: f.manifestPath });
  try { assert.equal((await mail()).result, "busy"); lock.assertOwned(); } finally { lock.release(); }
  assert.equal((await mail({ expectedHash: "stale" })).result, "stale");
  assert.equal((await mail({ readTransaction: () => ({}) })).result, "update");
  assert.deepEqual(f.calls, []);
  assert.equal((await mail()).saved, 1);
  assert.ok(clock.ms - arrived < 35 * MINUTE);
  assert.deepEqual(f.calls.flat(), ["arrival"]);
  assert.equal(f.historyReads, 0);
  assert.equal(f.state().history_id, "prior");
}));

test("PowerShell 5.1 starts the registered GUI action against a private argument recorder",
  { skip: process.platform !== "win32" }, () => mailbox(async x => {
    const { home, options, fake, ensure, build, f, clock, mail } = x;
    const recorded = join(home, "arguments.json");
    options.runnerPath = join(home, "record.mjs");
    writeFileSync(options.runnerPath, 'import { writeFileSync } from "node:fs";\n' +
      'writeFileSync(new URL("./arguments.json", import.meta.url), JSON.stringify(process.argv.slice(2)));\n');
    assert.equal(ensure(), "installed");
    const task = build();
    const path = join(home, "task.xml");
    writeFileSync(path, fake.tasks.get(task.name), "utf16le");
    const script = fileURLToPath(new URL("./fixtures/windows-mail-action.ps1", import.meta.url));
    const vars = ["SystemRoot", "WINDIR", "USERPROFILE", "HOME", "LOCALAPPDATA", "APPDATA", "TEMP", "TMP", "ProgramData", "Path"];
    const result = spawnSync(join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe"),
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, path],
      { windowsHide: true, timeout: 60_000, encoding: "utf8", env: Object.fromEntries(vars.map(k => [k,process.env[k]])) });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "5.1");
    const args = JSON.parse(readFileSync(recorded, "utf8"));
    assert.deepEqual(args, ["run", f.manifestPath, "--mail-definition-hash", task.definition_hash]);
    clock.ms += 45 * MINUTE;
    assert.equal((await mail({ expectedHash: args[3] })).saved, 1);
    assert.deepEqual(f.calls.flat(), ["arrival"]);
  }));

for (const cooldown of [false, true]) test(cooldown
  ? "the daily does not use a Drive turn to bypass a saved Gmail cooldown"
  : "a two-hour scheduled daily saves a new arrival between windows without opening a parallel writer", () => mailbox(async x => {
  const { f, clock, plan, options, home } = x;
  const key = "sha256:" + createHash("sha256").update(JSON.stringify(["gmail", "gmail", ["gmail"]])).digest("hex");
  if (cooldown) plan.sources.unshift({ ...plan.sources[0], key: "google_drive", run_key: "google_drive", source_names: ["drive"] });
  const definition = buildDailyRefreshDefinition(plan, { ...options, includeOwnerLogon: true });
  const arrived = start + 16 * MINUTE;
  let savedAt, held = false, windows = 0;
  f.messagePage = () => ({ ids: clock.ms >= arrived ? ["arrival", "known"] : ["known"], nextPageToken: null });
  f.onEnvelope = id => {
    assert.equal(held, true);
    assert.equal(id, "arrival");
    savedAt = clock.ms;
  };
  const result = await runDailyRefreshCli(f.manifestPath, { home, platform: "win32", principal: plan.identity.principal,
    environment: options.environment, runAcl: () => ({ status: 0 }),
    progressStore: { read: () => cooldown ? { identity: plan.identity.id, sources: {
      [key]: sourceProgress(null, { hold: "provider_cooldown" }, start) } } : null, write() {} },
    now: () => new Date(clock.ms), silent: true, definitionOptions: options, expectedDefinitionHash: definition.definition_hash,
    inspectSchedule: () => ({ installed: true, enabled: true, plan_matches_registered_definition: true, state: { owned: true, definition } }),
    buildPlan: async () => plan, brainModule: options.brainModule, mailRefresh: options, readUpdateTransaction: () => null,
    acquireLock: request => {
      const lock = acquireBrainLifecycleLock({ ...options.lockOptions, ...request });
      held = true;
      return { ...lock, release() { held = false; lock.release(); } };
    },
    runSource: async (source, lease) => {
      lease.assertOwned();
      assert.ok(lease.deadlineAt > clock.ms);
      if (cooldown) assert.equal(source.run_key, "google_drive");
      clock.ms = lease.deadlineAt;
      windows++;
      return { status: "partial", more_history: true,
        progress_checkpoint: { checkpoint_revision: "sha256:" + String(windows).padStart(64, "0") },
        entries: [{ key: source.run_key, status: "partial", gmail_budget_state: "progress" }] };
    }, readFreshness: async () => ({}), runBankFeed: async () => null, writeReceipt() {}, writeFailureLog() {} });
  assert.equal(result.kind, "daily_refresh");
  assert.equal(held, false);
  if (cooldown) {
    assert.ok(windows > 0 && clock.ms - start >= 45 * MINUTE);
    assert.deepEqual(f.calls, []);
    return;
  }
  assert.ok(windows > 1, JSON.stringify({ windows, clock, result }));
  assert.equal(clock.ms, start + 120 * MINUTE);
  assert.deepEqual(f.calls.flat(), ["arrival"]);
  assert.ok(savedAt >= arrived && savedAt - arrived <= 35 * MINUTE);
  assert.equal(f.state().history_id, "prior");
}));

test("resume after sleep rechecks the update fence under the lease, even after a clock change", () => mailbox(async x => {
  x.clock.ms += 49 * MINUTE;
  let reads = 0, wakes = 0;
  const result = await x.mail({
    sleep: async ms => { wakes++; assert.equal(ms, 90_000); x.clock.ms -= 60 * MINUTE; },
    readTransaction: () => ++reads === 1 ? null : { phase: "paused" },
  });
  assert.equal(wakes, 1);
  assert.equal(result.result, "update");
  assert.equal(reads, 2);
  assert.deepEqual(x.f.calls, []);
}));

test("a delayed Windows mail start respects a switch-off during the wake delay", () => mailbox(async x => {
  x.clock.ms += 49 * MINUTE;
  let wakes = 0;
  const result = await x.mail({ sleep: async ms => {
    wakes++;
    x.clock.ms += ms;
    x.manifest.corpora.gmail.enabled = false;
    x.save();
  } });
  assert.equal(wakes, 1);
  assert.equal(result.result, "no_gmail");
  assert.deepEqual(x.f.calls, []);
}));
