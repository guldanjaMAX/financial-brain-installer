// Windows, an update moves one daily task and an older one of the same Brain
// keeps running the older program. It is named, and it is switched off only
// after the owner's yes. Synthetic data and an in-memory Task Scheduler only.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cmdDaily, cmdDoctor, cmdSchedule, cmdUpdate, buildConfiguredDailyPlan } from "../brain.mjs";
import { buildDailyRefreshDefinition, createNativeDailyRefreshAdapter } from "../operations/daily-refresh-scheduler.mjs";
import { updateFixture } from "./fixtures/update-completion-1202.mjs";

const SID = "S-1-5-21-1111111111-2222222222-3333333333-1001";
const OTHER_SID = "S-1-5-21-1111111111-2222222222-3333333333-1002";
const ACCOUNT = "1".repeat(32);
const release = version => `C:\\Users\\Test Owner\\AppData\\Local\\FinancialBrain-v${version}\\node_modules\\brain-installer`;
const program = version => ({
  platform: "win32", nodePath: "C:\\Program Files\\nodejs\\node.exe",
  runnerPath: `${release(version)}\\operations\\daily-refresh-run.mjs`, brainPath: `${release(version)}\\brain.mjs`,
  windowsHostPath: `${release(version)}\\operations\\daily-refresh-host.js`,
  nodePathExists: () => true, nodePathStat: () => ({ isFile: () => true }), nodePathAccess: () => {}, nodeRealpath: p => p,
  runnerPathUsable: () => true, windowsHostUsable: () => true,
});
const settings = ({ worker = "fixture-brain", account = ACCOUNT, domain = "brain.example.invalid", database, hour = 9, version = "0.4.83", corpora } = {}) => ({
  client: { slug: "fixture", timezone: "UTC" },
  brain: { version, domain, worker_name: worker },
  infrastructure: { cloudflare: { account_id: account, storage: "d1", ...(database ? { d1_database_id: database, vectorize_index: "fixture" } : {}) } },
  operations: { daily_refresh: { enabled: true, timezone: "UTC", cron: `0 ${hour} * * *` } },
  corpora: corpora ?? { upload: { enabled: true } },
});
const NOW_ID = "11111111-2222-4333-8444-555555555555", OLD_ID = "99999999-2222-4333-8444-555555555555";
const LINE = 'Your Brain has two daily updates on, at 8:00 AM and 9:00 AM. Say "Help with my Brain" in Claude to keep just one.';

/** Task Scheduler in memory. It keeps what it is given and can lose a write. */
function pc(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "second daily's ")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tasks = new Map(), writes = [], state = { deaf: false, onChange: null };
  const spawn = (command, args) => {
    if (/whoami/u.test(command)) return { status: 0, stdout: `"PC\\owner","${SID}"\r\n`, stderr: "" };
    if (!/schtasks/u.test(command)) return { status: 1, stdout: "", stderr: "" };
    const name = args[args.indexOf("/TN") + 1];
    if (args[0] === "/Query" && args.includes("/TN")) return tasks.has(name)
      ? { status: 0, stdout: Buffer.from("\ufeff" + tasks.get(name), "utf16le"), stderr: Buffer.alloc(0) }
      : { status: 1, stdout: Buffer.alloc(0), stderr: "ERROR: The system cannot find the file specified." };
    // Two triggers give two rows for one task.
    if (args[0] === "/Query") return { status: 0, stderr: "", stdout: ["\\Other\\Control", ...tasks.keys(), ...tasks.keys()].map(n => `"${n}","N/A","Ready"\r\n`).join("") };
    writes.push(args.filter(arg => !arg.endsWith(".xml")).join(" "));
    assert.equal(args[0], "/Change", "a second daily is only ever switched, never deleted or rewritten");
    if (!state.deaf) flip(name, args.includes("/ENABLE"));
    state.onChange?.(name);
    return { status: 0 };
  };
  const flip = (name, on) => tasks.set(name, tasks.get(name).replace(/<Settings>[\s\S]*?<\/Settings>/u,
    part => part.replace(/<Enabled>.*?<\/Enabled>/u, `<Enabled>${on}</Enabled>`)));
  const adapter = createNativeDailyRefreshAdapter({ platform: "win32", home: root, spawn, environment: { SystemRoot: "C:\\Windows" } });
  const options = (version = "0.4.83", principal = `sid:${SID}`) => ({
    platform: "win32", principal, localTimezone: "UTC", existingSchedulerOwners: [],
    planLoad: async ({ m }) => Object.keys(m.corpora).map(key => ({ key, status: "ready" })),
    schedulerOptions: { ...program(version), home: root }, schedulerAdapter: adapter,
    lifecycleLockOptions: {}, withBrainLifecycleLock: async (_request, task) => task({ assertOwned() {} }),
  });
  const file = (name, m) => {
    const path = join(root, name);
    writeFileSync(path, typeof m === "string" ? m : JSON.stringify(m));
    return path;
  };
  async function daily(path, m, { version = "0.4.80", pair = false, principal, edit = text => text, form } = {}) {
    const plan = await buildConfiguredDailyPlan(m, path, options(version, principal));
    const old = version === "0.4.80";
    const definition = buildDailyRefreshDefinition(plan, { ...program(version), home: root, includeOwnerLogon: true,
      ...(form ?? (old ? { windowsLegacyPowerShell: true } : {})), windowsCatchUp: pair });
    tasks.set(definition.name, edit(definition.serialized));
    if (definition.retry) tasks.set(definition.retry.name, edit(definition.retry.serialized));
    return definition.name;
  }
  /** This Brain, moved to the new program, with its Catch up. */
  async function current(m = settings({ database: NOW_ID }), name = "brain.manifest.json") {
    const path = file(name, m);
    return { path, m, name: await daily(path, m, { version: "0.4.83", pair: true }) };
  }
  const status = path => cmdDaily(["status", path], { ...options(), localOnly: true, quiet: true });
  const say = async (action, path, approve, extra = {}) => cmdDaily([action, path], { ...options(), ...extra, quiet: true,
    flags: approve ? { approve } : {} });
  return { root, tasks, writes, state, adapter, options, file, daily, current, status, say, flip, dir: name => mkdirSync(join(root, name)) };
}
const quietTasks = s => new Map(s.tasks);

for (const [label, database] of [["no database ID", undefined], ["an earlier database ID", OLD_ID]]) {
  test(`an older daily whose settings have ${label} is named with its time and version`, async t => {
    const s = pc(t), { path, name } = await s.current();
    const alone = await s.status(path);
    assert.equal(alone.schedule.attention, null);
    const old = settings({ database, hour: 8, version: "0.4.80" }), oldPath = s.file("old settings.json", old);
    const older = await s.daily(oldPath, old), before = quietTasks(s);
    assert.notEqual(older, name);
    const printed = [];
    t.mock.method(console, "log", line => printed.push(line));
    await cmdSchedule(path, { ...s.options(), flags: { status: true, "all-configured": true, "local-only": true, json: true } });
    const { schedule } = JSON.parse(printed.join("\n"));
    assert.deepEqual(schedule.second_dailies, [{ time: "8:00 AM", program_version: "0.4.80", task_name: older, settings_file: oldPath }]);
    assert.equal(schedule.attention, LINE);
    // The current task itself is as good as before.
    for (const key of ["installed", "enabled", "verified", "definition_matches_plan", "needs_refresh"]) assert.equal(schedule[key], alone.schedule[key], key);
    assert.equal(schedule.needs_refresh, false);
    assert.deepEqual(s.tasks, before);
    assert.deepEqual(s.writes, [], "looking changes nothing");
  });
}

test("the same settings file under its earlier name is a second daily", async t => {
  const s = pc(t), { path, m } = await s.current();
  const older = await s.daily(path, { ...m, infrastructure: { cloudflare: { ...m.infrastructure.cloudflare, d1_database_id: undefined } } });
  const { schedule } = await s.status(path);
  assert.deepEqual(schedule.second_dailies?.map(row => row.task_name), [older]);
  assert.match(schedule.attention, /^Your Brain has two daily updates on, both at 9:00 AM\. /u);
});

test("another real Brain is never called a double", async t => {
  const s = pc(t), { path } = await s.current();
  const alone = await s.status(path);
  for (const [index, other] of [{ worker: "second-brain" }, { account: "2".repeat(32) }, { domain: "two.example.invalid" }].entries()) {
    const m = settings({ database: OLD_ID, hour: 8, version: "0.4.80", ...other });
    await s.daily(s.file(`brain ${index}.json`, m), m);
    // Each differs in one point only. Move it out of the way of the next one.
    assert.deepEqual((await s.status(path)).schedule, alone.schedule, JSON.stringify(other));
    s.tasks.delete([...s.tasks.keys()].at(-1));
  }
  const many = [["one.json", { worker: "one" }], ["two.json", { worker: "two" }]];
  for (const [name, other] of many) { const m = settings({ hour: 7, ...other }); await s.daily(s.file(name, m), m, { version: "0.4.83", pair: true }); }
  assert.deepEqual((await s.status(path)).schedule, alone.schedule);
  assert.equal((await s.say("second-off", path)).message, "I found no second daily update for your Brain. Nothing was changed.");
});

test("what cannot be read or is unclear is never called a double", async t => {
  const old = settings({ hour: 8, version: "0.4.80" });
  for (const [label, prepare] of [
    ["missing file", async s => s.daily(join(s.root, "gone.json"), old)],
    ["broken file", async s => s.daily(s.file("old.json", "{"), old)],
    ["folder in its place", async s => { s.dir("old.json"); return s.daily(join(s.root, "old.json"), old); }],
    ["no domain", async s => { const m = settings({ hour: 8, domain: undefined }); delete m.brain.domain; return s.daily(s.file("old.json", m), m); }],
    ["empty account", async s => s.daily(s.file("old.json", settings({ hour: 8, account: "" })), old)],
    ["another Windows user", async s => s.daily(s.file("old.json", old), old, { principal: `sid:${OTHER_SID}` })],
    ["an action that is not the described one", async s => s.daily(s.file("old.json", old), old,
      { edit: text => text.replace(/(definition-hash\\&quot; \\&quot;sha256:)[a-f0-9]{4}/u, "$10000") })],
    ["an unknown program", async s => s.daily(s.file("old.json", old), old,
      { edit: text => text.replace(/<Arguments>[^<]*<\/Arguments>/u, "<Arguments>-File C:\\other.ps1</Arguments>") })],
  ]) {
    const s = pc(t), { path } = await s.current();
    const size = s.tasks.size;
    const name = await prepare(s);
    assert.equal(s.tasks.size, size + 1, label);
    const { schedule } = await s.status(path);
    assert.equal(schedule.second_dailies, undefined, label);
    assert.equal(schedule.attention, null, label);
    assert.equal(schedule.other_dailies_unclear, 1, `${label} is still counted for support`);
    assert.equal((await s.say("second-off", path)).status, "unchanged", label);
    assert.ok(s.tasks.has(name));
    assert.deepEqual(s.writes, [], label);
  }
});

test("a switched-off older daily and a switched-off Brain have no double", async t => {
  const s = pc(t), { path, name } = await s.current(), alone = await s.status(path);
  const old = settings({ hour: 8, version: "0.4.80" }), older = await s.daily(s.file("old.json", old), old);
  s.flip(older, false);
  assert.deepEqual((await s.status(path)).schedule, alone.schedule);
  s.flip(older, true);
  assert.equal((await s.status(path)).schedule.attention, LINE);
  for (const task of [name, name.replace("Daily", "Catch up")]) s.flip(task, false);
  assert.equal((await s.status(path)).schedule.second_dailies, undefined);
});

test("one Brain with Daily and Catch up keeps its receipt, and an older pair counts once", async t => {
  const s = pc(t), { path } = await s.current();
  const { schedule } = await s.status(path);
  assert.equal(s.tasks.size, 2);
  assert.ok(!Object.keys(schedule).some(key => /second|unclear/u.test(key)));
  assert.equal(schedule.attention, null);
  const old = settings({ hour: 8, version: "0.4.82" });
  await s.daily(s.file("old.json", old), old, { version: "0.4.82", pair: true });
  assert.equal(s.tasks.size, 4);
  assert.deepEqual((await s.status(path)).schedule.second_dailies?.map(row => [row.time, row.program_version]), [["8:00 AM", "0.4.82"]]);
});

test("an earlier release's wording and what Windows writes back are still read", async t => {
  const old = settings({ hour: 8, version: "0.4.80" });
  for (const [label, form, edit] of [
    ["earlier words", undefined, text => text.replace("Daily refresh failed before starting.", "Daily imports did not start.")],
    ["windowless", {}, text => text.replace("Daily refresh failed before starting.", "Daily imports did not start.")],
    ["guarded", { windowsLegacyGuardedRunner: true }, text => text.replace("Daily refresh failed before starting.", "Daily imports did not start.")],
    ["direct", { windowsLegacyDirectRunner: true }, text => text],
    ["readback", undefined, text => text.replace("<RunLevel>LeastPrivilege</RunLevel>", "").replace("<LogonTrigger><Enabled>true</Enabled>", "<LogonTrigger>")
      .replace("PT60M", "PT1H").replace("<Hidden>false</Hidden>", "").replace(/(<LogonTrigger>[\s\S]*?<UserId>)[^<]*/u, "$1PC\\owner")],
  ]) {
    const s = pc(t), { path } = await s.current();
    const older = await s.daily(s.file("Owner's older settings, 2.json", old), old, { form, edit });
    const { schedule } = await s.status(path);
    assert.deepEqual(schedule.second_dailies?.map(row => [row.task_name, row.program_version]), [[older, "0.4.80"]], label);
  }
});

test("a Mac never looks for a second daily", async t => {
  const s = pc(t), { path } = await s.current();
  let looked = 0;
  const adapter = { read: () => null, otherDailies: () => { looked++; return { tasks: [], unclear: 0 }; } };
  const mac = { ...s.options(), platform: "darwin", principal: "uid:501", schedulerAdapter: adapter, schedulerOptions: { home: s.root }, quiet: true, localOnly: true };
  assert.equal((await cmdDaily(["status", path], mac)).schedule.installed, false);
  assert.equal((await cmdDaily(["second-off", path], { ...mac, flags: {} })).message, "This switch is only for Windows. Nothing was changed.");
  assert.equal(looked, 0);
});

test("the checkup says it in one calm line, once", async t => {
  const s = pc(t), { path } = await s.current();
  const checkup = async () => {
    const rows = [];
    await cmdDoctor(path, {
      doctorRunAll: async () => [], withAvailableCloudflareToken: async run => run(),
      buildUpgradePauseCheck: async () => ({ name: "upgrade state", status: "ok" }),
      buildAnthropicWorkerSecretCheck: async () => ({ name: "Anthropic Worker key", status: "ok" }),
      buildChecksumDriftCheck: async () => ({ name: "migration checksums", status: "ok" }),
      dailyRefreshOptions: { ...s.options(), bridgeOptions: { adapter: { inventory: () => ({ entries: [], ignored: 0 }) } } },
      readOwnerFreshness: async () => [], reportChecklist: row => rows.push(row),
    });
    return rows;
  };
  const alone = await checkup();
  assert.ok(alone.includes("✔ Daily update on, scheduled for 9:00 AM"), alone.join("\n"));
  const old = settings({ hour: 8, version: "0.4.80" });
  await s.daily(s.file("old.json", old), old);
  const rows = await checkup();
  assert.deepEqual(rows.filter(row => !alone.includes(row)), [LINE]);
  assert.deepEqual(rows.filter(row => row !== LINE), alone);
  assert.deepEqual(s.writes, []);
});

for (const double of [true, false]) test(`the update ${double ? "names the second daily at its end" : "keeps its short end with one daily"}`, async t => {
  const f = updateFixture(t, { acceptanceOptions: { healthyRetrieval: true } }), printed = [];
  t.mock.method(console, "log", (...parts) => printed.push(parts.join(" ")));
  t.mock.method(console, "warn", (...parts) => printed.push(parts.join(" ")));
  const old = settings({ hour: 8, version: "0.4.80" }), oldPath = join(f.root, "older settings.json");
  writeFileSync(oldPath, JSON.stringify(old));
  const identity = { id: "v1-0123456789abcdef01234567", principal: "sid:S-1-5-21-fixture" };
  const definition = buildDailyRefreshDefinition({ identity, manifest_path: oldPath, cron: "0 8 * * *", timezone: "UTC", max_runtime_minutes: 45,
    enabled: true, ready: true }, { ...program("0.4.80"), windowsLegacyPowerShell: true });
  let writes = 0;
  const { schedulerAdapter } = f.options.dailyRefreshOptions;
  if (double) schedulerAdapter.otherDailies = () => ({ unclear: 0, tasks: [{ identity, state: { exists: true, owned: true, enabled: true,
    definition: { ...definition, native_contract_valid: true } } }] });
  const setEnabled = schedulerAdapter.setEnabled;
  schedulerAdapter.setEnabled = (id, ...rest) => { if (id.id === identity.id) writes++; return setEnabled(id, ...rest); };
  delete f.options.reportUpdateFinish; delete f.options.reportUpdateGuidance;
  await cmdUpdate(f.manifestPath, { ...f.options, withBrainLifecycleLockWait: async (_request, task) => task({ assertOwned() {} }),
    installTechnicianSkills: () => [{ root: ".claude", status: "verified" }], registerImessageCapture: async () => ({ status: "unchanged" }) });
  const lines = printed.join("\n").split("\n");
  const end = lines.slice(lines.findIndex(line => /^Close \w+ and open it again\.$/u.test(line)));
  assert.deepEqual(end, ["Close Claude and open it again.", ...(double ? [LINE] : [])]);
  assert.equal(writes, 0, "an update never switches it off by itself");
});

for (const pair of [false, true]) test(`only the owner's yes switches the older ${pair ? "pair" : "daily"} off, and it can come back`, async t => {
  const s = pc(t), { path, name } = await s.current();
  const old = settings({ hour: 8, version: "0.4.80", corpora: { upload: { enabled: true }, google_drive: { enabled: pair }, _note: { enabled: true } } });
  const older = await s.daily(s.file("old.json", old), old, { pair }), before = quietTasks(s);
  const ask = await s.say("second-off", path);
  assert.equal(ask.status, "needs_owner_yes");
  assert.equal(ask.message, `${pair ? "Only the older update includes Google Drive. " : ""}` +
    "Shall I switch off the older 8:00 AM update? Your 9:00 AM update stays on, and I can switch the older one back on any time.");
  assert.deepEqual(ask.sources_only_in_older, pair ? ["google_drive"] : undefined);
  assert.equal(ask.task.task_name, older);
  assert.deepEqual(s.tasks, before, "a question changes nothing");
  assert.equal((await s.say("second-off", path, "0".repeat(16))).status, "unchanged");
  assert.deepEqual(s.writes, []);

  let locked = 0;
  const done = await s.say("second-off", path, ask.approval, { withBrainLifecycleLock: async (_r, task) => { locked++; return task({}); } });
  assert.equal(locked, 1);
  assert.equal(done.status, "switched_off");
  assert.equal(done.message, "Done. The older 8:00 AM update is off. Your 9:00 AM update stays on.");
  const olderNames = [older, ...(pair ? [older.replace("Daily", "Catch up")] : [])];
  assert.deepEqual(s.writes, olderNames.map(task => `/Change /TN ${task} /DISABLE`));
  assert.deepEqual([...s.tasks.keys()], [...before.keys()], "nothing is deleted");
  for (const [task, text] of s.tasks) assert.equal(text, olderNames.includes(task)
    ? before.get(task).replace(/(<AllowStartOnDemand>true<\/AllowStartOnDemand>)<Enabled>true/u, "$1<Enabled>false") : before.get(task), task);
  const after = await s.status(path);
  assert.equal(after.schedule.attention, null);
  assert.equal(after.schedule.second_dailies, undefined);
  assert.equal(after.schedule.enabled, true);
  assert.equal((await s.say("second-off", path)).message, "I found no second daily update for your Brain. Nothing was changed.");

  const back = await s.say("second-on", path);
  assert.equal(back.message, "Shall I switch the older 8:00 AM update back on? Your Brain will then have two daily updates on.");
  assert.equal((await s.say("second-on", path, ask.approval)).status, "unchanged", "the earlier yes was for another change");
  assert.equal((await s.say("second-on", path, back.approval)).status, "switched_on");
  assert.deepEqual(s.tasks, before);
  assert.ok(s.tasks.get(name).includes("<Enabled>true</Enabled>"));
});

test("the older daily stays on when it is the only one, or not proven older, or changed since the question", async t => {
  const make = async (over = {}, version = "0.4.80") => {
    const s = pc(t), mine = await s.current(), old = settings({ hour: 8, version, ...over });
    return { s, ...mine, old, oldPath: s.file("old.json", old), older: await s.daily(join(s.root, "old.json"), old, { version }) };
  };
  const only = await make(), first = await only.s.say("second-off", only.path);
  for (const task of [only.name, only.name.replace("Daily", "Catch up")]) only.s.flip(task, false);
  for (const approve of [undefined, first.approval]) {
    assert.equal((await only.s.say("second-off", only.path, approve)).message,
      "I left the 8:00 AM update on, because your other daily update is not ready. Nothing was changed.");
  }
  const broken = await make();
  const missing = { schedulerOptions: { ...broken.s.options().schedulerOptions, runnerPathUsable: () => false } };
  assert.match((await broken.s.say("second-off", broken.path, undefined, missing)).message, /^I left the 8:00 AM update on/u);

  const newer = await make({}, "0.4.85");
  assert.equal((await newer.s.say("second-off", newer.path)).message,
    "I could not confirm that the 8:00 AM update is the older one, so I left it on. Nothing was changed.");
  const same = await make({}, "0.4.83");
  assert.match((await same.s.say("second-off", same.path)).message, /^I could not confirm/u);

  const moved = await make(), asked = await moved.s.say("second-off", moved.path);
  writeFileSync(moved.oldPath, JSON.stringify({ ...moved.old, brain: { ...moved.old.brain, domain: "two.example.invalid" } }));
  assert.equal((await moved.s.say("second-off", moved.path, asked.approval)).message,
    "Your daily updates changed since I asked, so I changed nothing. I'll check again and ask once more.");

  const retimed = await make(), then = await retimed.s.say("second-off", retimed.path);
  retimed.s.tasks.set(retimed.older, retimed.s.tasks.get(retimed.older).replace("T08:00:00", "T07:00:00"));
  assert.equal((await retimed.s.say("second-off", retimed.path, then.approval)).status, "unchanged");
  for (const { s } of [only, broken, newer, same, moved, retimed]) assert.deepEqual(s.writes, []);
});

test("done is said only after Windows reads back as off, and the last daily is never left off", async t => {
  const make = async () => { const s = pc(t), mine = await s.current(), old = settings({ hour: 8, version: "0.4.80" });
    return { s, ...mine, older: await s.daily(s.file("old.json", old), old) }; };
  const deaf = await make(), ask = await deaf.s.say("second-off", deaf.path);
  deaf.s.state.deaf = true;
  const lost = await deaf.s.say("second-off", deaf.path, ask.approval);
  assert.equal(lost.status, "unconfirmed");
  assert.equal(lost.message, 'Windows did not confirm the change. Say "Check my Brain" in Claude to see which updates are on.');

  // The owner switches the current one off in the same moment.
  const race = await make(), yes = await race.s.say("second-off", race.path), before = quietTasks(race.s);
  race.s.state.onChange = () => { race.s.state.onChange = null; race.s.flip(race.name, false); };
  assert.match((await race.s.say("second-off", race.path, yes.approval)).message, /^I left the 8:00 AM update on/u);
  assert.equal(race.s.tasks.get(race.older), before.get(race.older));
});

test("the question to switch it back on counts the updates that will really be on", async t => {
  const s = pc(t), { path, name } = await s.current();
  const early = settings({ hour: 7, version: "0.4.80" }), old = settings({ database: OLD_ID, hour: 8, version: "0.4.80" });
  const seven = await s.daily(s.file("seven.json", early), early), eight = await s.daily(s.file("eight.json", old), old);
  s.flip(seven, false);
  assert.equal((await s.say("second-on", path)).message, "Shall I switch the older 7:00 AM update back on? Your Brain will then have 3 daily updates on.");
  s.flip(eight, false);
  assert.equal((await s.say("second-on", path)).message, "Shall I switch the older 7:00 AM update back on? Your Brain will then have two daily updates on.");
  for (const task of [name, name.replace("Daily", "Catch up")]) s.flip(task, false);
  assert.equal((await s.say("second-on", path)).message, "Shall I switch the older 7:00 AM update back on?");
  assert.deepEqual(s.writes, []);
});
