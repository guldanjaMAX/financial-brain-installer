// The Windows daily task: the exact registered text, tasks of earlier versions,
// rollback, and the jobs that borrow the same builder. Synthetic data only.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  buildDailyRefreshDefinition, createNativeDailyRefreshAdapter, installDailyRefreshSchedule, observedWindowsContract,
  pauseDailyRefreshSchedule, restoreDailyRefreshSchedule, removeDailyRefreshSchedule, statusDailyRefreshSchedule, windowsScriptHostDisabled,
} from "../operations/daily-refresh-scheduler.mjs";
import { runDailyRefreshCli } from "../operations/daily-refresh-run.mjs";
import { buildHistoryLoadDefinition } from "../operations/history-load-scheduler.mjs";

const SID = "S-1-5-21-1111111111-2222222222-3333333333-1001";
const identity = { id: "v1-0123456789abcdef01234567", principal: `sid:${SID}` };
const digest = letter => `sha256:${letter.repeat(64)}`;
const NODE = "C:\\Program Files\\nodejs\\node.exe";
const HOST = "C:\\Users\\Test Owner\\FinancialBrain-v1.2.3\\operations\\daily-refresh-host.js";
const plan = {
  identity, ready: true, enabled: true, cron: "1 8 * * *", timezone: "America/New_York", max_runtime_minutes: 45,
  manifest_path: "C:\\Users\\Test Owner\\Brain\\manifest.json", manifest_path_hash: digest("a"),
  manifest_content_hash: digest("b"), source_plan_hash: digest("c"), sources: [],
};
const options = {
  platform: "win32", includeOwnerLogon: true, nodePath: NODE, windowsHostPath: HOST,
  runnerPath: "C:\\Users\\Test Owner\\FinancialBrain-v1.2.3\\operations\\daily-refresh-run.mjs",
  brainPath: "C:\\Users\\Test Owner\\FinancialBrain-v1.2.3\\brain.mjs",
  nodePathExists: () => true, nodePathStat: () => ({ isFile: () => true }), nodePathAccess: () => {}, nodeRealpath: p => p,
  runnerPathUsable: () => true, windowsHostUsable: () => true,
};
const REPETITION = "<Repetition><Interval>PT2H</Interval><Duration>PT7H</Duration><StopAtDurationEnd>false</StopAtDurationEnd></Repetition>";
const golden = new URL("./fixtures/daily-task-windows.xml", import.meta.url);

/** Task Scheduler in memory: it keeps exactly the UTF-16 file it was given. */
function scheduler(t, runtime, taskSpec) {
  const home = mkdtempSync(join(tmpdir(), "daily-win-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const tasks = new Map(), calls = [];
  const spawn = (command, args) => {
    calls.push([command, ...args]);
    if (runtime && /powershell/u.test(command)) return { status: 0, stdout: JSON.stringify(runtime(args.at(-1))) };
    if (/whoami/u.test(command)) return { status: 0, stdout: `"PC\\owner","${SID}"\r\n`, stderr: "" };
    if (!/schtasks/u.test(command)) return { status: 1, stdout: "", stderr: "" };
    const name = args[args.indexOf("/TN") + 1];
    if (args[0] === "/Query" && args.includes("/TN")) return tasks.has(name)
      ? { status: 0, stdout: tasks.get(name), stderr: Buffer.alloc(0) }
      : { status: 1, stdout: Buffer.alloc(0), stderr: "ERROR: The system cannot find the file specified." };
    if (args[0] === "/Query") return { status: 0, stderr: "", stdout: ["\\Other\\Control", ...tasks.keys()].map(n => `"${n}","N/A","Ready"\r\n`).join("") };
    if (args[0] === "/Delete" && tasks.delete(name)) return { status: 0 };
    if (args[0] === "/Run" && tasks.has(name)) return { status: 0, stdout: "", stderr: "" };
    if (args[0] === "/Change" && tasks.has(name)) {
      const text = tasks.get(name).toString("utf16le").replace(/<Settings>[\s\S]*?<\/Settings>/u,
        part => part.replace(/<Enabled>.*?<\/Enabled>/u, `<Enabled>${args.includes("/ENABLE")}</Enabled>`));
      tasks.set(name, Buffer.from(text, "utf16le"));
      return { status: 0 };
    }
    if (args[0] === "/Create") {
      if (tasks.has(name) && !args.includes("/F")) return { status: 1, stdout: "", stderr: "exists" };
      tasks.set(name, readFileSync(args[args.indexOf("/XML") + 1]));
      return { status: 0, stdout: "", stderr: "" };
    }
    return { status: 1, stdout: "", stderr: "" };
  };
  const environment = { SystemRoot: "C:\\Windows" };
  const adapter = createNativeDailyRefreshAdapter({ platform: "win32", home, spawn, environment, taskSpec });
  const put = definition => {
    tasks.set(definition.name, Buffer.from("\ufeff" + definition.serialized, "utf16le"));
    if (definition.retry) put(definition.retry);
  };
  return { home, tasks, calls, adapter, put, settings: { ...options, home, adapter } };
}

test("the Task Scheduler definition is exactly the reviewed text", () => {
  const { serialized, retry } = buildDailyRefreshDefinition(plan, options);
  assert.equal(serialized, readFileSync(golden, "utf8"));
  assert.ok(retry.serialized.includes(`<CalendarTrigger>${REPETITION}<StartBoundary>2000-01-01T10:01:00</StartBoundary>`));
  assert.equal(retry.serialized, readFileSync(new URL("./fixtures/daily-task-retry.xml", import.meta.url), "utf8"));
  for (const kept of ["<LogonType>InteractiveToken</LogonType>", "<RunLevel>LeastPrivilege</RunLevel>",
    "<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>", "<StartWhenAvailable>true</StartWhenAvailable>",
    "<WakeToRun>true</WakeToRun>", "<ExecutionTimeLimit>PT60M</ExecutionTimeLimit>",
    "<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>", "<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
    `<LogonTrigger><Enabled>true</Enabled><Delay>PT1M</Delay><UserId>${SID}</UserId></LogonTrigger>`]) assert.ok(serialized.includes(kept), kept);
  const command = /<Arguments>([^<]*)<\/Arguments>/u.exec(serialized)[1];
  assert.match(command, /-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -Command/u);
  // PowerShell 5.1 has none of these operators.
  assert.doesNotMatch(command.replace("error?.code", ""), /\?\?|\?\.|&amp;&amp;|\|\|/u);
});

test("the primary is unchanged and the separate retry uses the same approved action", () => {
  const before = buildDailyRefreshDefinition(plan, { ...options, windowsCatchUp: false });
  const after = buildDailyRefreshDefinition(plan, options);
  assert.equal(after.serialized, before.serialized);
  assert.equal(after.definition_hash, before.definition_hash);
  assert.equal(after.native_definition_hash, before.native_definition_hash);
  assert.notEqual(after.retry.native_definition_hash, before.native_definition_hash);
  assert.equal(after.retry.native_contract.command, before.native_contract.command);
  assert.equal(after.retry.native_contract.arguments, before.native_contract.arguments);
});

test("only our exact repetition is accepted on the daily task", () => {
  const definition = buildDailyRefreshDefinition(plan, options);
  const { serialized } = definition.retry;
  const read = text => observedWindowsContract(text, { dailyRetry: true }).valid;
  assert.equal(read(serialized.replace("WakeToRun>false", "WakeToRun>true")), false);
  assert.equal(observedWindowsContract(definition.serialized.replace("<CalendarTrigger>", "<CalendarTrigger>" + REPETITION), { dailyLogonOwnerSid: SID }).valid, false);
  assert.equal(read(serialized), true);
  // Windows writes the default away and can spell a duration differently.
  assert.equal(read(serialized.replace("<StopAtDurationEnd>false</StopAtDurationEnd>", "")), true);
  assert.equal(read(serialized.replace("PT7H", "PT420M")), true);
  for (const [from, to] of [["PT2H", "PT1M"], ["PT7H", "P1D"], ["<StopAtDurationEnd>false", "<StopAtDurationEnd>true"],
    ["<Duration>PT7H</Duration>", ""]]) assert.equal(read(serialized.replace(from, to)), false, to);
  assert.equal(read(serialized.replace(REPETITION, REPETITION + REPETITION)), false);
});

test("a task of 0.4.80 keeps running after the update, is reported for refresh, and is refreshed once", t => {
  for (const form of [{ windowsHostPath: null }, {}]) {
    const s = scheduler(t);
    s.put(buildDailyRefreshDefinition(plan, { ...options, ...form, windowsCatchUp: false }));
    const old = statusDailyRefreshSchedule(plan, s.settings);
    assert.equal(old.plan_matches_registered_definition, true);
    assert.equal(old.registered_runner_usable, true);
    assert.equal(old.verified, false);
    assert.equal(old.attention, form.windowsHostPath === null ? "daily schedule needs refresh (windowless host)" : "daily schedule needs refresh (same-day catch-up)");
    assert.equal(installDailyRefreshSchedule(plan, s.settings).changed, true);
    const now = statusDailyRefreshSchedule(plan, s.settings);
    assert.equal(now.verified, true);
    assert.equal(now.needs_refresh, false);
    assert.equal(installDailyRefreshSchedule(plan, s.settings).changed, false);
    assert.equal(s.tasks.size, 2);
  }
});

test("a changed repetition is still refused as another definition", t => {
  const s = scheduler(t);
  const definition = buildDailyRefreshDefinition(plan, options);
  s.put(definition);
  s.put({ ...definition.retry, serialized: definition.retry.serialized.replace("PT2H", "PT5M") });
  const status = statusDailyRefreshSchedule(plan, s.settings);
  assert.equal(status.plan_matches_registered_definition, false);
  assert.equal(status.verified, false);
});

test("going back to an earlier version takes the repetition out", async t => {
  const bin = "C:\\Users\\Test Owner\\.brain\\bin\\brain.mjs";
  for (const keepHost of [false, true]) {
    const s = scheduler(t);
    const built = buildDailyRefreshDefinition(plan, { ...options, runnerPath: bin });
    s.put(built);
    s.adapter.prepareLegacyDailyRollback(bin, ...(keepHost ? [{ keepHost }] : []));
    const { definition } = s.adapter.read(identity);
    const expected = buildDailyRefreshDefinition(plan, { ...options, runnerPath: bin, windowsCatchUp: false,
      ...(keepHost ? {} : { windowsHostPath: null }) });
    assert.equal(definition.native_contract_valid, true);
    assert.equal(definition.definition_hash, built.definition_hash);
    assert.equal(definition.native_definition_hash, expected.native_definition_hash);
    assert.equal(definition.retry, undefined);
    assert.equal(s.tasks.size, 1);
    const writes = () => s.calls.filter(call => call[1] === "/Create").length;
    const before = writes();
    s.adapter.prepareLegacyDailyRollback(bin, { keepHost: true });
    assert.equal(writes(), before, "nothing to do a second time");
  }
});

test("an earlier version agrees on the approved identity, so its runner accepts this task", {
  skip: process.env.DAILY_PREVIOUS_PACKAGE ? false : "set DAILY_PREVIOUS_PACKAGE to an unpacked earlier version",
}, async () => {
  const previous = await import(pathToFileURL(join(process.env.DAILY_PREVIOUS_PACKAGE, "operations/daily-refresh-scheduler.mjs")));
  const before = previous.buildDailyRefreshDefinition(plan, options);
  assert.equal(before.definition_hash, buildDailyRefreshDefinition(plan, options).definition_hash);
  const same = [{}, { windowsHostPath: null }].some(form =>
    before.serialized === buildDailyRefreshDefinition(plan, { ...options, ...form, windowsCatchUp: false }).serialized);
  assert.equal(same, true, "this version rebuilds the exact task of the earlier one");
});

test("the history job and a paused daily do not get the repetition", () => {
  const history = buildHistoryLoadDefinition(plan, { ...options, runnerPath: "C:\\Brain\\operations\\history-load-run.mjs" });
  assert.equal(history.serialized.split("<Repetition>").length, 2);
  assert.ok(history.serialized.includes("<Interval>PT5M</Interval><Duration>P1D</Duration>"));
  assert.equal(buildDailyRefreshDefinition(plan, { ...options, includeOwnerLogon: false }).serialized.includes("<Repetition>"), false);
});

test("macOS uses launchd calendar times with no Windows repetition", () => {
  const mac = buildDailyRefreshDefinition({ ...plan, identity: { ...identity, principal: "uid:501" }, manifest_path: "/tmp/m.json" },
    { platform: "darwin", includeOwnerLogon: true, nodePath: "/usr/local/bin/node", runnerPath: "/tmp/run.mjs", brainPath: "/tmp/brain.mjs", nodeRealpath: p => p });
  assert.equal(mac.serialized.includes("Repetition"), false);
  assert.equal(mac.native_contract.catch_up, true);
});

test("the new runner still accepts the start of a task registered by 0.4.80, and reports a changed plan", async t => {
  for (const [name, form, changed] of [["0.4.80", { windowsHostPath: null, windowsCatchUp: false }], ["new", {}], ["new, changed plan", {}, true]]) {
    const s = scheduler(t), manifestPath = join(realpathSync(s.home), "manifest.json");
    writeFileSync(manifestPath, JSON.stringify({ client: { slug: "synthetic" }, brain: { worker_name: "synthetic-brain" }, operations: { daily_refresh: { enabled: true, cron: "1 8 * * *" } } }));
    const local = { ...plan, manifest_path: manifestPath, timezone: "UTC", sources: [] };
    const registered = buildDailyRefreshDefinition(local, { ...options, ...form });
    s.put(registered);
    const reports = [];
    const run = runDailyRefreshCli(manifestPath, {
      now: () => new Date(2026, 11, 23, 12), platform: "win32", home: s.home, principal: identity.principal, expectedDefinitionHash: registered.definition_hash, silent: true,
      ensureBrainDirectoryAccess: () => {}, brainModule: {}, buildPlan: () => changed ? { ...local, source_plan_hash: digest("e") } : local,
      schedulerAdapter: s.adapter, definitionOptions: options, readUpdateTransaction: () => null, machineLockRoot: s.home,
      acquireLock: () => ({ assertOwned() {}, release() {} }), readFreshness: async () => ({}), username: "owner", runAcl: () => ({ status: 0 }),
      environment: { SystemRoot: "C:\\Windows" }, reportHealth: r => { reports.push(r); },
    });
    if (changed) await assert.rejects(run, { code: "daily_schedule_definition_obsolete" });
    else assert.equal((await run).reason_code, "daily_no_source_check", name);
    assert.equal(reports.length, 1);
    assert.equal(reports[0].result, changed ? "definition_obsolete" : "deferred", name);
    assert.ok(Date.parse(reports[0].due_at) < new Date(2026, 11, 23, 12).getTime() === Boolean(changed), name);
  }
});

test("Windows keeps only the initial wake and verifies a separate non-waking retry task", t => {
  const s = scheduler(t);
  const installed = installDailyRefreshSchedule(plan, s.settings);
  assert.ok(installed.verified);
  assert.equal(s.tasks.size, 2);
  const xml = [...s.tasks.values()].map(data => data.toString("utf16le"));
  assert.equal(xml.filter(text => text.includes("<WakeToRun>true")).length, 1);
  assert.equal(xml.filter(text => text.includes("<LogonTrigger>")).length, 1);
  const retry = xml.find(text => text.includes("<Repetition>"));
  assert.match(retry, /<WakeToRun>false/);
  assert.match(retry, /T10:01:00/);
  assert.match(retry, /<Interval>PT2H/);
});

test("the isolated native probe registers and removes both tasks disabled under its own names", t => {
  const names = ["\\Probe\\Initial", "\\Probe\\Later"];
  const s = scheduler(t, null, { name: () => names[0], retryName: () => names[1] });
  const definition = buildDailyRefreshDefinition(plan, s.settings);
  s.adapter.install(definition, { enabled: false });
  assert.deepEqual([...s.tasks.keys()], names);
  for (const xml of s.tasks.values()) assert.match(xml.toString("utf16le"), /<Settings>[\s\S]*?<Enabled>false<\/Enabled>/u);
  const status = statusDailyRefreshSchedule(plan, s.settings);
  assert.equal(status.verified, true);
  assert.equal(status.enabled, false);
  assert.equal(status.state.retry_enabled, false);
  assert.equal(removeDailyRefreshSchedule(plan, s.settings).verified, true);
  assert.equal(s.tasks.size, 0);
});

test("an unreadable machine policy still checks user policy and cannot abort the daily", () => {
  for (const userDisabled of [false, true]) {
    const hives = [];
    const off = windowsScriptHostDisabled({ platform: "win32", spawn(_command, args) {
      hives.push(args[1].slice(0, 4));
      if (userDisabled && hives.length === 2) return { status: 0, stdout: "Enabled REG_DWORD 0x0" };
      throw Object.assign(new Error("registry unavailable"), { code: "EACCES" });
    } });
    assert.deepEqual(hives, ["HKLM", "HKCU"]);
    assert.equal(off, userDisabled);
  }
});

test("a disabled Windows Script Host uses the same PowerShell action on both tasks", t => {
  const s = scheduler(t);
  let reads = 0;
  const settings = { ...s.settings, windowsHostPath: undefined, windowsScriptHostDisabled: () => { reads++; return true; } };
  const { definition, verified } = installDailyRefreshSchedule(plan, settings);
  assert.equal(verified, true);
  assert.ok(reads > 0);
  assert.equal(s.tasks.size, 2);
  assert.match(definition.native_contract.command, /powershell\.exe$/iu);
  assert.equal(definition.retry.native_contract.command, definition.native_contract.command);
  assert.equal(definition.retry.native_contract.arguments, definition.native_contract.arguments);
  assert.match(definition.retry.serialized, /<WakeToRun>false<\/WakeToRun>/u);
  assert.equal(statusDailyRefreshSchedule(plan, settings).verified, true);
});

test("Mac schedules five local starts two hours apart, even across midnight", () => {
  const mac = buildDailyRefreshDefinition({ ...plan, cron:"1 19 * * *", identity: { ...identity, principal:"uid:501" }, manifest_path:"/tmp/m.json" },
    { platform:"darwin", nodePath:"/usr/local/bin/node", runnerPath:"/tmp/run.mjs", brainPath:"/tmp/brain.mjs", nodeRealpath:p=>p });
  assert.deepEqual([...mac.serialized.matchAll(/<key>Hour<\/key><integer>(\d+)<\/integer><key>Minute<\/key><integer>1<\/integer>/gu)].map(m=>Number(m[1])), [19,21,23,1,3]);
});


function macRegistration(t) {
  const home = mkdtempSync(join(tmpdir(), "mac-catchup-"));
  t.after(() => rmSync(home, { recursive:true, force:true }));
  const job = { ...plan, identity: { ...identity, principal: "uid:501" }, manifest_path: join(home, "m.json"),
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone };
  let state;
  const writes = [];
  const settings = { ...options, platform:"darwin", home, nodePath:"/usr/local/bin/node", runnerPath:join(home, "run.mjs"),
    brainPath:join(home,"brain.mjs"), now:()=>new Date(2026, 11, 23, 11, 15), adapter:{
      read:() => state, install(definition, { expected, enabled }) {
        assert.equal(expected, state);
        writes.push(definition);
        state = { ...state, definition, enabled };
      },
    } };
  const registered = macCatchUp => ({ exists:true, enabled:true, owned:true, identity:job.identity,
    definition:buildDailyRefreshDefinition(job, { ...settings, macCatchUp }) });
  const old = registered(false);
  state = registered(true);
  return { job, settings, writes, old, updated: state };
}

test("Mac status reports the next actual local retry only for a five-start registration", t => {
  const { job, settings, old } = macRegistration(t);
  const status = statusDailyRefreshSchedule(job, settings);
  assert.equal(status.verified, true);
  assert.equal(status.next_run_at, new Date(2026, 11, 23, 12, 1).toISOString());
  const legacy = statusDailyRefreshSchedule(job, { ...settings, adapter: { read:()=>old } });
  assert.equal(legacy.plan_matches_registered_definition, true);
  assert.equal(legacy.needs_refresh, true);
  assert.equal(legacy.next_run_at, new Date(2026, 11, 24, 8, 1).toISOString());
});

test("Mac rollback restores the previous calendar only over the verified replacement", t => {
  const { settings, writes, old, updated } = macRegistration(t);
  assert.equal(old.definition.definition_hash, updated.definition.definition_hash);
  assert.notEqual(old.definition.native_definition_hash, updated.definition.native_definition_hash);
  assert.throws(() => restoreDailyRefreshSchedule(old, { ...settings, expectedReplacement: old }), /changed/);
  assert.equal(writes.length, 0);
  assert.equal(restoreDailyRefreshSchedule(old, { ...settings, expectedReplacement: updated }).verified, true);
  assert.deepEqual(writes, [old.definition]);
});

test("pause, restore and removal include the retry task and protect a foreign replacement", t => {
  const s = scheduler(t);
  const { definition } = installDailyRefreshSchedule(plan, s.settings);
  const snapshot = pauseDailyRefreshSchedule(plan, s.settings);
  assert.equal(s.adapter.read(identity).retry_enabled, false);
  assert.equal(s.adapter.read(identity).enabled, false);
  assert.equal(restoreDailyRefreshSchedule(snapshot, s.settings).verified, true);
  assert.equal(s.adapter.read(identity).retry_enabled, true);
  s.put({ ...definition.retry, serialized: definition.retry.serialized.replace("daily-retry-v1", "foreign-v1") });
  const count = s.calls.length;
  assert.throws(() => removeDailyRefreshSchedule(plan, s.settings), /foreign/);
  assert.ok(s.calls.length > count);
  assert.equal(s.tasks.size, 2);
  s.put(definition.retry);
  assert.equal(removeDailyRefreshSchedule(plan, s.settings).removed, true);
  assert.equal(s.tasks.size, 0);
});

test("a first start with a retry task starts the daily once and still refuses a changed one", t => {
  const s = scheduler(t);
  const { definition } = installDailyRefreshSchedule(plan, s.settings);
  const { state } = statusDailyRefreshSchedule(plan, s.settings);
  assert.ok(state.definition.retry);
  const runs = () => s.calls.filter(call => call.includes("/Run"));
  s.adapter.start(identity, { expected: state });
  assert.deepEqual(runs().map(call => call.at(-1)), [definition.name], "only the daily itself, once");
  s.put({ ...definition.retry, serialized: definition.retry.serialized.replace("PT2H", "PT5M") });
  assert.throws(() => s.adapter.start(identity, { expected: state }), /changed before its first start/);
  s.put({ ...definition.retry, serialized: definition.retry.serialized.replace("daily-retry-v1", "foreign-v1") });
  assert.throws(() => s.adapter.start(identity, { expected: state }), /foreign/);
  s.put(definition.retry);
  pauseDailyRefreshSchedule(plan, s.settings);
  assert.throws(() => s.adapter.start(identity, { expected: s.adapter.read(identity) }), /changed before its first start/);
  assert.equal(runs().length, 1);
  // A daily from an earlier version has no second task and starts as before.
  restoreDailyRefreshSchedule({ ...state, identity, definition }, s.settings);
  s.tasks.delete(definition.retry.name);
  s.adapter.start(identity, { expected: s.adapter.read(identity) });
  assert.equal(runs().length, 2);
});

test("status and bank evidence take the latest actual start and the next available retry", t => {
  const definition = buildDailyRefreshDefinition(plan, options);
  const locator = Buffer.from(definition.retry.name, "utf16le").toString("base64");
  const starts = [];
  const s = scheduler(t, script => {
    const retry = script.includes(locator);
    starts.push(retry);
    return { known: true, running: false, exit_code: retry ? 0 : 1,
      last_run_at: retry ? "2026-12-23T17:01:00.000Z" : "2026-12-23T13:01:00.000Z",
      next_run_at: retry ? "2026-12-23T19:01:00.000Z" : "2026-12-24T13:01:00.000Z" };
  });
  s.put(definition);
  const status = statusDailyRefreshSchedule(plan, s.settings);
  assert.deepEqual(starts, [false, true]);
  assert.equal(status.native_last_run_at, "2026-12-23T17:01:00.000Z");
  assert.equal(status.native_exit_code, 0);
  assert.equal(status.next_run_at, "2026-12-23T19:01:00.000Z");
});
