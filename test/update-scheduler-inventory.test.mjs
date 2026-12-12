import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { cmdUpdate } from "../brain.mjs";
import { memoryRecoveryScheduler } from "./fixtures/isolated-update-schedulers.mjs";
import { buildWhatsappDrainSchedulerPlan } from "../operations/whatsapp-drain-scheduler.mjs";
import { buildDriveSchedulerPlan, captureInstalledSchedulerDefinition, renderLaunchAgentPlist, restoreScheduler } from "../operations/drive-scheduler.mjs";
import { buildImessageSchedulerPlan, installImessageScheduler, IMESSAGE_SCHEDULER_SPEC, pauseImessageScheduler,
  restoreImessageScheduler } from "../operations/imessage-scheduler.mjs";
import { imessageRuntimePath } from "../operations/imessage-runtime.mjs";
import { repairImessageCapture } from "../operations/imessage-capture-repair.mjs";
import { buildCuratedSchedulerPlan, renderCuratedLaunchAgentPlist } from "../operations/curated-sync-scheduler.mjs";
import * as quickbooks from "../operations/quickbooks-schedule.mjs";
import { buildWhatsappDaemonPlan, renderDaemonPlist } from "../operations/whatsapp-daemon.mjs";
import { dailyRefreshIdentity } from "../operations/daily-refresh-plan.mjs";
import { quotePosixArgument } from "../operations/command-display.mjs";
import { SCHEDULED_PROVIDER_IDS } from "../operations/provider-scheduler.mjs";
import { buildDailyRefreshDefinition, readDailyRefreshUpdateTransaction, writeDailyRefreshUpdateTransaction } from "../operations/daily-refresh-scheduler.mjs";
import { captureAdditionalUpdateSchedulers, pauseAdditionalUpdateScheduler, reconcileAdditionalUpdateScheduler,
  updateSchedulerFix, schedulerUpdateRow, renderUpdateSchedulerRows, releaseUpdateSchedulerReservations } from "../operations/update-scheduler-inventory.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const uid = process.getuid?.() ?? 501;
const macTest = (name, body) => test(name, { skip: process.platform === "win32" && "macOS simulation requires POSIX ownership and file modes" }, body);
// HOME alone does not isolate launchd's GUI domain. Fail before any host
// scheduler or credential helper can run if an injected adapter is lost.
const hostCalls = [];
test.before(() => {
  for (const method of ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync"]) {
    const original = childProcess[method];
    test.mock.method(childProcess, method, (command, ...args) => {
      if (/^(?:launchctl|security|wrangler|schtasks|powershell|pwsh)(?:\.exe)?$/u.test(basename(String(command))) ||
          (method.startsWith("exec") && /\b(?:launchctl|security|wrangler|schtasks)\b/u.test(String(command)))) {
        hostCalls.push(method);
        throw new Error("host scheduler or credential helper reached instead of the fixture adapter");
      }
      return original(command, ...args);
    });
  }
  syncBuiltinESMExports();
});
test.after(() => {
  test.mock.restoreAll();
  syncBuiltinESMExports();
  assert.deepEqual(hostCalls, [], "all scheduler and credential boundaries stayed injected");
});
const decode = value => value.replaceAll("&amp;", "&").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&apos;", "'");
function parsePlist(bytes) {
  const text = String(bytes);
  const field = name => decode(text.match(new RegExp(`<key>${name}</key>\\s*<string>([^<]*)</string>`))?.[1] ?? "");
  const args = text.match(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/)?.[1] ?? "";
  return { Label: field("Label"), WorkingDirectory: field("WorkingDirectory"),
    EnvironmentVariables: { BRAIN_MANIFEST_PATH: field("BRAIN_MANIFEST_PATH"), WA_DATA_DIR: field("WA_DATA_DIR") },
    RunAtLoad: /<key>RunAtLoad<\/key>\s*<true\s*\/>/u.test(text),
    ProgramArguments: [...args.matchAll(/<string>([^<]*)<\/string>/g)].map(match => decode(match[1])) };
}

function fixture({ aliasHome = false } = {}) {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), "scheduler-case-")));
  const requestedHome = aliasHome ? join(directory, "alias") : directory;
  if (aliasHome) symlinkSync(".", requestedHome, "dir");
  // Update resolves the manifest to its physical path before capture. Keep
  // saved argv, WorkingDirectory and loaded paths on that same fixture path,
  // including macOS temporary directories reached through /var aliases.
  const home = realpathSync(requestedHome);
  const manifestPath = join(home, "brain.manifest.json");
  const keyPath = join(home, "fixture-admin");
  writeFileSync(keyPath, randomBytes(32).toString("hex"), { mode: 0o600 });
  const m = { client: { slug: "fixture", timezone: "UTC" },
    brain: { version: "0.4.18", domain: "brain.example.invalid", worker_name: "fixture-brain" },
    infrastructure: { cloudflare: { storage: "d1", account_id: "1".repeat(32), d1_database_id: "11111111-2222-4333-8444-555555555555" } },
    corpora: { whatsapp: { enabled: true } }, operations: { admin_key_secret: `file://${keyPath}` } };
  writeFileSync(manifestPath, JSON.stringify(m), { mode: 0o600 });
  const loaded = new Map();
  const disabled = new Set();
  const calls = [], finish = [], reports = [], starts = [];
  const native = { platform: "darwin", uid, home, nodePath: process.execPath,
    brainPath: join(ROOT, "brain.mjs"), parseInstalledPlist: parsePlist,
    lockProbeSpawn: () => ({ status: 0 }) };
  const launchctl = args => {
    calls.push(args);
    if (args[0] === "list") return { status: 0, stdout: `PID Status Label\n${[...loaded.keys()].map(service => `- 0 ${service.split("/").at(-1)}`).join("\n")}\n` };
    if (args[0] === "print-disabled") return { status: 0, stdout: `disabled services = {\n${[...disabled].map(service => `"${service.split("/").at(-1)}" => true`).join("\n")}\n}` };
    if (args[0] === "disable") disabled.add(args[1]);
    if (args[0] === "enable") disabled.delete(args[1]);
    if (args[0] === "print") {
      const item = loaded.get(args[1]);
      if (!item) return { status: 113, stderr: "not found" };
      return { status: 0, stdout: `path = ${item.path}\nstate = waiting\nproperties = ${item.runAtLoad ? "runatload" : "none"}\narguments = {\n${item.args.join("\n")}\n}\n` };
    }
    if (args[0] === "bootout") loaded.delete(args[1]);
    if (args[0] === "bootstrap") {
      const definition = parsePlist(readFileSync(args[2]));
      if (definition.RunAtLoad) starts.push(definition.ProgramArguments[2]);
      loaded.set(`${args[1]}/${definition.Label}`, { path: args[2], args: definition.ProgramArguments, runAtLoad: definition.RunAtLoad });
    }
    return { status: 0, stdout: "" };
  };
  native.launchctl = launchctl;
  const plan = { identity: { id: "v1-0123456789abcdef", principal: `uid:${uid}` },
    manifest_path: manifestPath, platform: "darwin", enabled: false, ready: true, sources: [] };
  let upgrades = 0;
  const options = {
    interactive: false, discoverInstalledManifest: () => ({ path: manifestPath }),
    answerSetupNeedsRecovery: () => false, adoptCloudflareAuthProfile: async () => {},
    readUpdateBacklog: async () => ({ pending: 0 }), withCloudflareControl: async action => action(),
    cmdVerify: async () => {}, cmdUpgrade: async () => { upgrades++; return { daily_final_state: { active: true, query_ready: true, pending: 0 } }; },
    lifecycleLockOptions: { platform: "darwin", machineLockRoot: join(home, "machine-locks") },
    reconcileExistingOwnerAgents: null, writeClaudeWorkspaceGuideAfterUpdate: null,
    installTechnicianSkills: () => [{ root: ".codex", status: "verified" }],
    reportSkillRefreshOk: () => {}, reportSkillRefreshWarning: () => {},
    reportUpdateFinish: text => finish.push(text), reportUpdateSchedulers: rows => reports.push(rows),
    dailyRefreshOptions: { platform: "darwin", existingSchedulerOwners: [], planDailyRefresh: async () => plan,
      recoverySchedulerOptions: memoryRecoveryScheduler(),
      schedulerAdapter: { read: () => ({ exists: false, owned: false, enabled: false }) },
      schedulerOptions: { ...native, machineLockRoot: join(home, "machine-locks") },
      legacySchedulerOptions: native, syncSourceExpectations: false },
  };
  function installFile(plan, text) {
    mkdirSync(dirname(plan.plistPath), { recursive: true, mode: 0o700 });
    writeFileSync(plan.plistPath, text, { mode: 0o600 });
    loaded.set(plan.service, { path: plan.plistPath, args: plan.programArguments });
  }
  return { home, requestedHome, manifestPath, m, native, options, calls, finish, reports, loaded, disabled, installFile, starts, dailyPlan: plan,
    upgrades: () => upgrades, close: () => rmSync(directory, { recursive: true, force: true }) };
}

function imessageFixture(version = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version) {
  const f = fixture();
  f.m.brain.version = version;
  f.m.corpora = { imessage: { enabled: true } };
  writeFileSync(f.manifestPath, JSON.stringify(f.m), { mode: 0o600 });
  // Exercise the owner default, without the node override used by older tests.
  delete f.native.nodePath;
  return f;
}

for (const shape of ["node", "runtime"]) macTest(`iMessage installed capture accepts the ${shape} executable shape`, () => {
  const f = imessageFixture(shape === "node" ? "0.4.46" : undefined);
  try {
    const plan = buildImessageSchedulerPlan(f.manifestPath, { ...f.native,
      ...(shape === "node" ? { nodePath: process.execPath } : {}) });
    f.installFile(plan, renderLaunchAgentPlist(plan));
    let parses = 0;
    const snapshot = captureInstalledSchedulerDefinition(f.manifestPath, { ...f.native, spec: IMESSAGE_SCHEDULER_SPEC,
      parseInstalledPlist: bytes => { parses++; return parsePlist(bytes); } });
    assert.equal(parses, 1, "capture parsed the saved definition");
    assert.ok(f.calls.some(call => call[0] === "print" && call[1] === plan.service));
    assert.equal(snapshot.wasLoaded, true);
    assert.equal(snapshot.serialized, readFileSync(plan.plistPath, "utf8"));
    assert.equal(parsePlist(snapshot.serialized).ProgramArguments[0],
      shape === "node" ? process.execPath : imessageRuntimePath(f.home));
  } finally { f.close(); }
});

macTest("iMessage capture rejects other, relative, look-alike and wrong-home executables even with an override", () => {
  const f = imessageFixture();
  try {
    const plan = buildImessageSchedulerPlan(f.manifestPath, f.native);
    const expected = imessageRuntimePath(f.home);
    for (const executable of ["/opt/bin/python", "node", ".brain/imessage-runtime/Financial Brain Messages",
      `${expected}-copy`, imessageRuntimePath(join(f.home, "other-home")),
      expected.replace("/imessage-runtime/", "/imessage-runtime/../imessage-runtime/")]) {
      const changed = { ...plan, programArguments: [executable, ...plan.programArguments.slice(1)] };
      f.installFile(changed, renderLaunchAgentPlist(changed));
      let parses = 0;
      assert.throws(() => captureInstalledSchedulerDefinition(f.manifestPath, {
        ...f.native, nodePath: executable, spec: IMESSAGE_SCHEDULER_SPEC,
        parseInstalledPlist: bytes => { parses++; return parsePlist(bytes); },
      }), /stable owner argument contract/);
      assert.equal(parses, 1, "each rejection reached the installed definition contract");
    }
  } finally { f.close(); }
});

macTest("Drive capture still requires node even when an explicit override names the Messages runtime", () => {
  const f = imessageFixture();
  try {
    f.m.corpora.google_drive = { enabled: true };
    f.m.operations.ingest_cron = "0 9 * * *";
    writeFileSync(f.manifestPath, JSON.stringify(f.m), { mode: 0o600 });
    const plan = buildDriveSchedulerPlan(f.manifestPath, { ...f.native, nodePath: imessageRuntimePath(f.home) });
    f.installFile(plan, renderLaunchAgentPlist(plan));
    let parses = 0;
    assert.throws(() => captureInstalledSchedulerDefinition(f.manifestPath, {
      ...f.native, nodePath: plan.nodePath,
      parseInstalledPlist: bytes => { parses++; return parsePlist(bytes); },
    }), /stable owner argument contract/);
    assert.equal(parses, 1, "the non-iMessage rejection reached the contract");
  } finally { f.close(); }
});

macTest("a node-shaped first update writes the default Messages runtime", async () => {
  const f = imessageFixture("0.4.46");
  try {
    const old = buildImessageSchedulerPlan(f.manifestPath, { ...f.native, nodePath: process.execPath });
    f.installFile(old, renderLaunchAgentPlist(old));
    await cmdUpdate(f.manifestPath, f.options);
    assert.equal(f.upgrades(), 1, "the first update reached the injected remote upgrade");
    assert.equal(f.reports.flat().find(row => row.kind === "imessage-capture")?.state, "moved");
    assert.equal(parsePlist(readFileSync(old.plistPath)).ProgramArguments[0], imessageRuntimePath(f.home));
  } finally { f.close(); }
});

macTest("a runtime-shaped repeat update reaches upgrade and keeps its current scheduler", async () => {
  const f = imessageFixture();
  try {
    const installed = installImessageScheduler(f.manifestPath, { ...f.native, registrationOnly: true });
    await cmdUpdate(f.manifestPath, f.options);
    assert.equal(f.upgrades(), 1, "the repeat update reached the injected remote upgrade");
    assert.equal(f.reports.at(-1).find(row => row.kind === "imessage-capture")?.state, "already current");
    assert.equal(parsePlist(readFileSync(installed.plistPath)).ProgramArguments[0], imessageRuntimePath(f.home));
  } finally { f.close(); }
});

macTest("inventory captures the default Messages runtime written by the current installer", async () => {
  const f = imessageFixture();
  try {
    const installed = installImessageScheduler(f.manifestPath, { ...f.native, registrationOnly: true });
    assert.equal(installed.loaded, true, "the real installer wrote and loaded the fixture definition");
    const entries = await captureAdditionalUpdateSchedulers(f.m, f.manifestPath, f.options.dailyRefreshOptions);
    try {
      assert.equal(entries.filter(entry => entry.snapshot.jobKind === "imessage-capture").length, 1);
    } finally { releaseUpdateSchedulerReservations(entries); }
  } finally { f.close(); }
});

macTest("capture repair inspects the default Messages runtime before reaching scheduled capture", async () => {
  const f = imessageFixture();
  try {
    const installed = installImessageScheduler(f.manifestPath, { ...f.native, registrationOnly: true });
    let runs = 0;
    const before = f.calls.length;
    const repaired = await repairImessageCapture({ manifestPath: f.manifestPath, manifest: f.m,
      platform: "darwin", native: f.native, lifecycle: f.options.lifecycleLockOptions }, {
      readWatermark: () => 0,
      run: () => { runs++; return { complete: true, highWater: 0, accepted: 0 }; },
    });
    assert.ok(f.calls.slice(before).some(call => call[0] === "print" && call[1] === installed.service),
      "repair used native installed-definition inspection");
    assert.equal(repaired.status, "quiet");
    assert.equal(runs, 1, "repair reached the injected capture boundary after real inspection");
  } finally { f.close(); }
});

for (const shape of ["node", "runtime"]) macTest(`iMessage rollback restores and reads back the exact ${shape} definition`, () => {
  const f = imessageFixture(shape === "node" ? "0.4.46" : undefined);
  try {
    const plan = buildImessageSchedulerPlan(f.manifestPath, { ...f.native,
      ...(shape === "node" ? { nodePath: process.execPath } : {}) });
    const bytes = renderLaunchAgentPlist(plan);
    f.installFile(plan, bytes);
    const captured = captureInstalledSchedulerDefinition(f.manifestPath, { ...f.native, spec: IMESSAGE_SCHEDULER_SPEC });
    const paused = pauseImessageScheduler(f.manifestPath, { ...f.native, authorizedSnapshot: captured });
    assert.equal(f.loaded.has(plan.service), false);
    const before = f.calls.length;
    const restored = restoreImessageScheduler(f.manifestPath, paused, f.native);
    assert.equal(restored.verified, true);
    assert.equal(f.loaded.has(plan.service), true);
    assert.equal(readFileSync(plan.plistPath, "utf8"), bytes);
    const calls = f.calls.slice(before);
    const bootstrap = calls.findIndex(call => call[0] === "bootstrap");
    assert.ok(bootstrap >= 0 && calls.slice(bootstrap + 1).filter(call => call[0] === "print").length >= 2,
      "rollback reached both status and restoredCapture readbacks after bootstrap");
  } finally { f.close(); }
});

macTest("temporary home aliases and physical homes exercise the same update proof", async () => {
  for (const aliasHome of [false, true]) for (const state of ["stale", "current", "disabled"]) {
    const f = fixture({ aliasHome });
    try {
      if (aliasHome) assert.notEqual(f.requestedHome, realpathSync(f.requestedHome), "the alias arm reaches physical path resolution");
      const old = buildWhatsappDrainSchedulerPlan(f.manifestPath, { ...f.native,
        ...(state !== "current" ? { brainPath: join(f.home, "old", "brain.mjs") } : {}) });
      f.installFile(old, renderLaunchAgentPlist(old));
      if (state === "disabled") { f.loaded.delete(old.service); f.disabled.add(old.service); }
      let failure;
      try { await cmdUpdate(f.manifestPath, f.options); } catch (error) { failure = error; }
      assert.ok(f.calls.some(call => call[0] === "print" && call[1] === old.service), "every arm reached installed ownership inspection");
      assert.ifError(failure);
      assert.equal(f.home, realpathSync(f.requestedHome));
      assert.equal(f.upgrades(), 1);
      assert.equal(f.reports.flat().find(row => row.kind === "whatsapp-drain")?.state, state === "current" ? "already current" : "moved");
      assert.equal(f.loaded.has(old.service), state !== "disabled");
      if (state === "disabled") assert.ok(f.calls.every(call => call[0] !== "bootstrap"));
    } finally { f.close(); }
  }
});

macTest("inventory names the failed proof without exposing the native error", async () => {
  for (const defect of [null, "launch state", "idle state", "saved definition", "manifest binding", "loaded definition"]) {
    const f = fixture();
    try {
      const plan = buildWhatsappDrainSchedulerPlan(f.manifestPath, f.native);
      f.installFile(plan, renderLaunchAgentPlist(plan));
      const nativeLaunch = f.native.launchctl;
      f.native.launchctl = args => {
        const result = nativeLaunch(args);
        if (args[0] !== "print" || args[1] !== plan.service) return result;
        if (defect === "launch state") return { status: 77, stderr: "private native diagnostic" };
        if (defect === "idle state") return { ...result, stdout: result.stdout.replace("state = waiting", "state = running\npid = 2468") };
        return result;
      };
      if (defect === "saved definition") chmodSync(plan.plistPath, 0o644);
      if (defect === "manifest binding") writeFileSync(plan.plistPath,
        renderLaunchAgentPlist(plan).replace(`<string>${plan.path}</string>`, `<string>${join(f.home, "other.manifest.json")}</string>`));
      if (defect === "loaded definition") f.loaded.set(plan.service, { path: plan.plistPath, args: [...plan.programArguments, "foreign-argument"] });
      let entries, failure;
      try { entries = await captureAdditionalUpdateSchedulers(f.m, f.manifestPath, f.options.dailyRefreshOptions); } catch (error) { failure = error; }
      assert.ok(f.calls.some(call => call[0] === "print" && call[1] === plan.service), "every proof arm reached native inspection");
      assert.ok(f.calls.every(call => ["print", "list", "print-disabled"].includes(call[0])), "capture is read only");
      if (defect) {
        assert.equal(failure?.code, "UPDATE_SCHEDULERS_INCOMPLETE");
        assert.ok(failure.message.includes(`${defect} proof failed`), `missing ${defect} diagnostic: ${failure.message}`);
        const reason = failure.scheduler_results.find(row => row.kind === "whatsapp-drain").reason;
        assert.ok(!reason.includes(f.home) && !reason.includes("private native diagnostic"), "proof reasons contain only fixed public text");
      } else {
        assert.ifError(failure);
        assert.equal(entries.length, 1, "the healthy control produces an owned snapshot");
      }
    } finally { f.close(); }
  }
});

macTest("real update moves a stale drain and accepts a current drain control", async () => {
  for (const stale of [true, false]) {
    const f = fixture();
    try {
      const old = buildWhatsappDrainSchedulerPlan(f.manifestPath, { ...f.native,
        ...(stale ? { brainPath: join(f.home, "old-runtime", "brain.mjs"), schedulerPath: join(f.home, "old-runtime", "whatsapp-drain-scheduler.mjs") } : {}) });
      f.installFile(old, renderLaunchAgentPlist(old));
      await cmdUpdate(f.manifestPath, f.options);
      assert.equal(f.upgrades(), 1, "the real update dispatched the injected remote boundary");
      assert.ok(f.calls.some(call => call[0] === "print" && call[1] === old.service), "inventory inspected this job");
      const expected = buildWhatsappDrainSchedulerPlan(f.manifestPath, f.native);
      assert.deepEqual(f.loaded.get(old.service)?.args, expected.programArguments);
      const row = f.reports.flat().find(row => row.kind === "whatsapp-drain");
      assert.equal(row?.state, stale ? "moved" : "already current");
      assert.match(f.finish.join("\n"), /WhatsApp drain schedule verified/);
    } finally { f.close(); }
  }
});

macTest("similar foreign label is inspected and left untouched beside an owned drain", async () => {
  const f = fixture();
  try {
    const own = buildWhatsappDrainSchedulerPlan(f.manifestPath, f.native);
    f.installFile(own, renderLaunchAgentPlist(own));
    const foreignPath = join(dirname(own.plistPath), "com.brain-installer.fixture-other.whatsapp-drain.plist");
    const foreign = renderLaunchAgentPlist(own).replaceAll(own.label, "com.brain-installer.fixture-other.whatsapp-drain");
    writeFileSync(foreignPath, foreign, { mode: 0o600 });
    await cmdUpdate(f.manifestPath, f.options);
    assert.ok(f.calls.some(call => call[0] === "print" && call[1] === own.service), "owned control reached the decision");
    assert.equal(readFileSync(foreignPath, "utf8"), foreign);
    assert.ok(f.reports.flat().some(row => row.kind === "whatsapp-drain"));
    assert.ok(f.calls.every(call => !call.some(arg => arg.includes("fixture-other"))));
  } finally { f.close(); }
});

function curated(f, stale) {
  const planPath = join(f.home, "curated-plan.json");
  writeFileSync(planPath, JSON.stringify({ schema_version: 1, root: "corpus", expected_documents: 1,
    expected_roles: { authoritative: 1, superseded: 0, plain: 0 }, ledger_namespace: "fixture-curated-namespace",
    documents: [{ relative_path: "fixture.md", role: "authoritative", legacy_source_type: "curated", legacy_source_id: "fixture-id", metadata: {} }],
    transforms: { authoritative: { content_prefix: "", title_prefix: "" }, superseded: { content_prefix: "", title_prefix: "" }, plain: { content_prefix: "", title_prefix: "" } },
    common_metadata: {}, cloudflare_target: { manifest: f.manifestPath, backend: "cloudflare_d1" },
    ledger_file: "curated-ledger.json", scheduler: { slug: "fixture-curated", cron: "10 7 * * *", timezone: "UTC" } }), { mode: 0o600 });
  const plan = buildCuratedSchedulerPlan(planPath, { ...f.native,
    ...(stale ? { schedulerPath: join(f.home, "old-runtime", "curated-sync-scheduler.mjs") } : {}) });
  f.installFile(plan, renderCuratedLaunchAgentPlist(plan));
  return { planPath, plan };
}

for (const defect of ["unreadable", "empty", "unbound arguments", "unsafe plan path", "missing saved definition"])
macTest(`curated ${defect} renders a refusal before update mutation`, async () => {
  const f = fixture();
  try {
    const { plan, planPath } = curated(f, false);
    const manifestBytes = readFileSync(f.manifestPath, "utf8");
    const original = readFileSync(plan.plistPath, "utf8");
    if (defect === "missing saved definition") rmSync(plan.plistPath);
    else writeFileSync(plan.plistPath, defect === "unreadable" ? "{}" : defect === "empty" ? ""
      : defect === "unsafe plan path" ? original.replace(planPath, `${planPath}\t`)
      : original.replace("<string>run</string>", "<string>unknown</string>"));
    const bytes = defect === "missing saved definition" ? null : readFileSync(plan.plistPath, "utf8");
    let failure;
    try { await cmdUpdate(f.manifestPath, f.options); } catch (error) { failure = error; }
    assert.ok(f.calls.some(call => call[0] === "list"), "native inventory decision was reached");
    assert.equal(failure?.code, "UPDATE_SCHEDULERS_INCOMPLETE", failure?.stack);
    const row = failure.scheduler_results.find(item => item.kind === "curated-sync");
    assert.equal(row?.state, "COULD NOT MOVE", "candidate reached the curated refusal decision");
    assert.ok(row.fix.includes(quotePosixArgument(plan.plistPath)), "unknown plan recovery identifies the quoted job file");
    assert.match(row.fix, /reviewed private plan.*reinstall/u);
    assert.doesNotMatch(row.fix, /undefined|reinstall\s+(?:''|""|<)/u);
    assert.equal(f.upgrades(), 0);
    assert.equal(readFileSync(f.manifestPath, "utf8"), manifestBytes, "refusal cannot rewrite the manifest");
    assert.ok(f.calls.every(call => ["list", "print-disabled", "print"].includes(call[0])), "refusal cannot mutate native state");
    if (bytes === null) assert.equal(existsSync(plan.plistPath), false, "refusal cannot recreate a missing job file");
    else assert.equal(readFileSync(plan.plistPath, "utf8"), bytes);
    // The same discovered candidate becomes a healthy control after repair.
    f.installFile(plan, original);
    f.reports.length = 0;
    await cmdUpdate(f.manifestPath, f.options);
    assert.equal(f.upgrades(), 1);
    assert.equal(f.reports.flat().find(item => item.kind === "curated-sync")?.state, "already current");
  } finally { f.close(); }
});

test("every scheduler kind renders recovery with missing or unsafe locators", () => {
  const manifestPath = join(tmpdir(), "owner's folder", "brain.manifest.json");
  const jobPath = join(tmpdir(), "owner's folder", "com.brain-installer.fixture.curated-sync.plist");
  const kinds = ["curated-sync", "daily", "quickbooks-task", "whatsapp-daemon", "drive-ingest",
    "folder-ingest", "imessage-capture", "whatsapp-drain", ...SCHEDULED_PROVIDER_IDS.map(provider => `${provider}-ingest`)];
  for (const kind of kinds) {
    for (const path of [undefined, null, "", "/fixture/unsafe\tplan", manifestPath]) {
      const fix = updateSchedulerFix(kind, path, undefined, jobPath);
      const rendered = renderUpdateSchedulerRows([schedulerUpdateRow(kind, "COULD NOT MOVE", "fixture proof failed", fix)]);
      assert.match(rendered, /COULD NOT MOVE.*\nFix: .+/u);
      assert.doesNotMatch(fix, /undefined|null|[\u0000-\u001f\u007f]/u);
      if (kind === "curated-sync") assert.ok(fix.includes(quotePosixArgument(jobPath)));
    }
  }
  const known = updateSchedulerFix("curated-sync", manifestPath, manifestPath, jobPath);
  assert.ok(known.endsWith(`reinstall ${quotePosixArgument(manifestPath)}`), "known-plan control retains the exact quoted command");
});

macTest("a recovered curated snapshot with no plan locator still identifies its job", async () => {
  const f = fixture();
  let entries = [];
  try {
    const { plan } = curated(f, false);
    entries = await captureAdditionalUpdateSchedulers(f.m, f.manifestPath, f.options.dailyRefreshOptions);
    assert.equal(entries.length, 1, "the ownership decision produced a real recovery candidate");
    releaseUpdateSchedulerReservations(entries);
    const snapshot = { identity: f.dailyPlan.identity, exists: false, enabled: false, definition: null };
    const transactionOptions = { home: f.home, manifestPath: f.manifestPath,
      machineLockRoot: join(f.home, "machine-locks"), now: () => new Date("2026-10-06T18:00:00.000Z") };
    const save = legacySnapshots => writeDailyRefreshUpdateTransaction({ plan: f.dailyPlan, snapshot,
      phase: "preparing", legacySnapshots, remoteMutationMayHaveStarted: false }, transactionOptions);
    save(entries.map(entry => ({ ...entry, snapshot: { ...entry.snapshot, planPath: undefined } })));
    const before = f.calls.length;
    await assert.rejects(cmdUpdate(f.manifestPath, f.options), error => {
      assert.equal(error.code, "UPDATE_SCHEDULERS_INCOMPLETE");
      const row = error.scheduler_results.find(item => item.kind === "curated-sync");
      assert.match(row?.reason ?? "", /recovery ownership no longer matches/u, "the saved snapshot reached hydration validation");
      assert.ok(row.fix.includes(quotePosixArgument(plan.plistPath)), "recovery must identify the available job path");
      return true;
    });
    assert.equal(f.upgrades(), 0);
    assert.ok(f.calls.slice(before).every(call => ["list", "print-disabled", "print"].includes(call[0])));
    save(entries);
    await cmdUpdate(f.manifestPath, f.options);
    assert.equal(f.upgrades(), 1, "the exact saved plan is the healthy recovery control");
  } finally { releaseUpdateSchedulerReservations(entries); f.close(); }
});

macTest("older curated runtime moves through reviewed reinstall; current control passes", async () => {
  for (const stale of [true, false]) {
    const f = fixture();
    try {
      const { plan } = curated(f, stale);
      let failure;
      try { await cmdUpdate(f.manifestPath, f.options); } catch (error) { failure = error; }
      assert.ok(f.calls.some(call => call[0] === "print" && call[1] === plan.service), "curated ownership reached native inspection");
      const row = f.reports.flat().find(row => row.kind === "curated-sync");
      assert.ok(row, "curated job is in the update result");
      if (failure) {
        assert.equal(row.state, "COULD NOT MOVE");
        assert.ok(row.fix.includes("reinstall"));
        assert.match(failure.message, /COULD NOT MOVE/);
        assert.equal(f.finish.length, 0, "failure has no completion headline");
      } else assert.equal(row.state, stale ? "moved" : "already current");
      assert.equal(failure, undefined, "the bound plan permits both old and current runtimes");
    } finally { f.close(); }
  }
});

test("Windows task uses stable manifest identity and exact new runtime readback", async () => {
  for (const foreign of ["owner", "action", null]) {
    const f = fixture();
    try {
      f.m.corpora = { quickbooks: { enabled: true } };
      f.m.operations.quickbooks_schedule = { enabled: true, timezone: "UTC" };
      writeFileSync(f.manifestPath, JSON.stringify(f.m), { mode: 0o600 });
      const options = { platform: "win32", principal: "sid:S-1-5-21-100-200-300-1001", localTimezone: "UTC", now: new Date("2026-01-01T00:00:00Z") };
      const plan = quickbooks.planQuickBooksSchedule({ m: f.m, manifestPath: f.manifestPath, ...options });
      const paths = { platform: "win32", nodePath: String.raw`C:\Runtime\node.exe`, brainPath: String.raw`C:\Runtime\brain.mjs`, runnerPath: String.raw`C:\Runtime\quickbooks-schedule.mjs` };
      const old = quickbooks.buildQuickBooksScheduleDefinition(plan, { ...paths, nodePath: String.raw`C:\OldRuntime\node.exe`,
        ...(foreign === "action" ? { runnerPath: String.raw`C:\Other\unrelated.mjs` } : {}) });
      let state = { exists: true, owned: foreign !== "owner", enabled: true, definition: old };
      const events = [];
      const adapter = { read: () => { events.push("read"); return state; },
        setEnabled: (_identity, enabled) => { events.push(`enabled:${enabled}`); state = { ...state, enabled }; },
        install: definition => { events.push("install"); state = { exists: true, owned: true, enabled: true, definition }; } };
      options.quickBooksSchedulerOptions = { ...paths, adapter, runtimeUsable: () => true };
      let entries, failure;
      try { entries = await captureAdditionalUpdateSchedulers(f.m, f.manifestPath, options); } catch (error) { failure = error; }
      assert.ok(events.includes("read"), "both arms reached native ownership inspection");
      if (foreign) {
        assert.match(failure?.message ?? "", /COULD NOT MOVE/);
        assert.ok(events.every(event => event === "read"), "foreign task was never mutated");
      } else {
        assert.ifError(failure);
        assert.equal(entries.length, 1);
        await pauseAdditionalUpdateScheduler(f.m, f.manifestPath, entries[0], options);
        const row = await reconcileAdditionalUpdateScheduler(f.m, f.manifestPath, entries[0], options);
        assert.equal(row.state, "moved");
        assert.ok(events.includes("install"), "control reached reviewed registration");
        assert.equal(quickbooks.statusQuickBooksSchedule(plan, options.quickBooksSchedulerOptions).verified, true);
      }
    } finally { f.close(); }
  }
});

macTest("same exact label with another manifest refuses before update and never mutates", async () => {
  const f = fixture();
  try {
    const other = join(f.home, "other.manifest.json");
    writeFileSync(other, JSON.stringify(f.m), { mode: 0o600 });
    const foreign = buildWhatsappDrainSchedulerPlan(other, f.native);
    const original = renderLaunchAgentPlist(foreign);
    f.installFile(foreign, original);
    await assert.rejects(cmdUpdate(f.manifestPath, f.options), /COULD NOT MOVE/);
    assert.ok(f.calls.some(call => call[0] === "print" && call[1] === foreign.service));
    assert.ok(f.calls.every(call => ["print", "list", "print-disabled"].includes(call[0])));
    assert.equal(readFileSync(foreign.plistPath, "utf8"), original);
    assert.equal(f.upgrades(), 0);
    assert.equal(f.finish.length, 0);
  } finally { f.close(); }
});

macTest("a disabled drain keeps its disabled intent without launching even once", async () => {
  for (const word of ["true", "disabled"]) {
  const f = fixture();
  try {
    const plan = buildWhatsappDrainSchedulerPlan(f.manifestPath, { ...f.native, brainPath: join(f.home, "old", "brain.mjs") });
    f.installFile(plan, renderLaunchAgentPlist(plan));
    f.loaded.delete(plan.service);
    f.disabled.add(plan.service);
    const nativeLaunch = f.native.launchctl;
    f.native.launchctl = args => {
      const result = nativeLaunch(args);
      return args[0] === "print-disabled" ? { ...result, stdout: result.stdout.replaceAll("=> true", `=> ${word}`) } : result;
    };
    await cmdUpdate(f.manifestPath, f.options);
    assert.ok(f.calls.some(call => call[0] === "print" && call[1] === plan.service));
    assert.ok(f.calls.every(call => call[0] !== "bootstrap"), "disabled intent cannot allow a transient ingest");
    assert.equal(f.loaded.has(plan.service), false);
    assert.equal(f.reports.flat().find(row => row.kind === "whatsapp-drain")?.state, "moved");
  } finally { f.close(); }
  }
});

macTest("a disabled but still loaded job is refused before mutation", async () => {
  const f = fixture();
  try {
    const plan = buildWhatsappDrainSchedulerPlan(f.manifestPath, f.native);
    f.installFile(plan, renderLaunchAgentPlist(plan));
    f.disabled.add(plan.service);
    await assert.rejects(cmdUpdate(f.manifestPath, f.options), /COULD NOT MOVE/);
    assert.ok(f.calls.some(call => call[0] === "print-disabled"), "native enablement was inspected");
    assert.equal(f.upgrades(), 0);
    assert.ok(f.calls.every(call => ["print", "list", "print-disabled"].includes(call[0])));
  } finally { f.close(); }
});

macTest("a new owned job appearing after the snapshot blocks completion", async () => {
  const f = fixture();
  try {
    const originalUpgrade = f.options.cmdUpgrade;
    f.options.cmdUpgrade = async (...args) => {
      const result = await originalUpgrade(...args);
      curated(f, true);
      return result;
    };
    await assert.rejects(cmdUpdate(f.manifestPath, f.options), /COULD NOT MOVE/);
    assert.equal(f.upgrades(), 1, "race is injected after the initial inventory");
    assert.equal(f.finish.length, 0);
  } finally { f.close(); }
});

macTest("daemon ownership needs a manifest marker, with a bound daemon control", async () => {
  for (const bound of [false, true]) {
    const f = fixture();
    try {
      f.options.dailyRefreshOptions.whatsappDaemonOptions = { binaryPath: process.execPath };
      const plan = buildWhatsappDaemonPlan(f.manifestPath, { ...f.native, binaryPath: process.execPath });
      let text = renderDaemonPlist(plan);
      if (!bound) text = text.replace(/\s*<key>BRAIN_MANIFEST_PATH<\/key><string>[^<]*<\/string>/u, "");
      f.installFile(plan, text);
      let failure;
      try { await cmdUpdate(f.manifestPath, f.options); } catch (error) { failure = error; }
      if (bound) {
        assert.ifError(failure);
        assert.ok(f.calls.some(call => call[0] === "print" && call[1] === plan.service));
        assert.equal(f.reports.flat().find(row => row.kind === "whatsapp-daemon")?.state, "already current");
      } else {
        assert.match(failure?.message ?? "", /COULD NOT MOVE/);
        assert.ok(f.reports.flat().some(row => row.kind === "whatsapp-daemon"), "unbound job reached the ownership refusal");
        assert.ok(f.calls.every(call => ["print", "list", "print-disabled"].includes(call[0])));
        assert.equal(f.upgrades(), 0);
      }
    } finally { f.close(); }
  }
});

macTest("failed drain readback is nonzero, reports every repair, and a retry uses the receipt", async () => {
  const f = fixture();
  try {
    const old = buildWhatsappDrainSchedulerPlan(f.manifestPath, { ...f.native, brainPath: join(f.home, "old", "brain.mjs") });
    f.installFile(old, renderLaunchAgentPlist(old));
    curated(f, true);
    const nativeLaunch = f.native.launchctl;
    let fail = true;
    f.native.launchctl = args => {
      const result = nativeLaunch(args);
      if (fail && args[0] === "bootstrap" && args[2].endsWith("whatsapp-drain.plist")) {
        const active = f.loaded.get(old.service);
        f.loaded.set(old.service, { ...active, args: [...active.args, "foreign-argument"] });
      }
      return result;
    };
    await assert.rejects(cmdUpdate(f.manifestPath, f.options), /COULD NOT MOVE/);
    assert.equal(f.upgrades(), 1);
    assert.ok(f.calls.some(call => call[0] === "bootstrap"), "failure reached real scheduler registration");
    assert.equal(f.finish.length, 0);
    assert.equal(f.reports.flat().find(row => row.kind === "whatsapp-drain")?.state, "COULD NOT MOVE");
    assert.equal(f.reports.flat().find(row => row.kind === "curated-sync")?.state, "moved");
    const receiptPath = join(f.home, ".brain", "daily-update-transactions", "v1-0123456789abcdef.json");
    assert.equal(JSON.parse(readFileSync(receiptPath)).phase, "recovery_required");
    fail = false;
    // An attended native repair restores a provable definition before retry.
    const current = buildWhatsappDrainSchedulerPlan(f.manifestPath, f.native);
    f.loaded.set(old.service, { path: old.plistPath, args: current.programArguments });
    await cmdUpdate(f.manifestPath, f.options);
    assert.equal(f.finish.length, 1);
  } finally { f.close(); }
});

macTest("a recovered curated snapshot cannot move a different manifest's job", async () => {
  const f = fixture(), other = fixture();
  try {
    curated(f, false);
    const options = f.options.dailyRefreshOptions;
    const entries = await captureAdditionalUpdateSchedulers(f.m, f.manifestPath, options);
    assert.equal(entries.length, 1, "the plan ownership decision produced a real snapshot");
    await pauseAdditionalUpdateScheduler(f.m, f.manifestPath, entries[0], options);
    const mutations = () => f.calls.filter(call => !["print", "list", "print-disabled"].includes(call[0])).length;
    const before = mutations();
    const foreign = await reconcileAdditionalUpdateScheduler(other.m, other.manifestPath, entries[0], options);
    assert.equal(foreign.state, "COULD NOT MOVE");
    assert.equal(mutations(), before, "the refused recovery cannot mutate the other job");
    const control = await reconcileAdditionalUpdateScheduler(f.m, f.manifestPath, entries[0], options);
    assert.equal(control.state, "already current");
    assert.ok(mutations() > before, "the exact-manifest control reached reinstall");
  } finally { f.close(); other.close(); }
});

macTest("a loaded-only daily job blocks update, with an absent-job control", async () => {
  for (const loadedOnly of [true, false]) {
    const f = fixture();
    try {
      const identity = dailyRefreshIdentity(f.m, `uid:${uid}`);
      const label = `com.financialbrain.daily.${identity.id}`;
      const directory = join(f.home, "Library", "LaunchAgents");
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      if (loadedOnly) f.loaded.set(`gui/${uid}/${label}`, { path: join(directory, `${label}.plist`), args: ["fixture"] });
      let failure;
      try { await cmdUpdate(f.manifestPath, f.options); } catch (error) { failure = error; }
      assert.ok(f.calls.some(call => call[0] === "list"), "both arms reached native inventory");
      if (loadedOnly) {
        assert.match(failure?.message ?? "", /COULD NOT MOVE/);
        assert.equal(f.upgrades(), 0);
      } else {
        assert.ifError(failure);
        assert.equal(f.upgrades(), 1);
      }
    } finally { f.close(); }
  }
});

macTest("final inventory cannot replace captured disabled intent with a concurrent native edit", async () => {
  for (const changed of [false, true]) {
    const f = fixture();
    try {
      const plan = buildWhatsappDrainSchedulerPlan(f.manifestPath, { ...f.native, brainPath: join(f.home, "old", "brain.mjs") });
      f.installFile(plan, renderLaunchAgentPlist(plan));
      f.loaded.delete(plan.service); f.disabled.add(plan.service);
      const nativeLaunch = f.native.launchctl;
      let inventories = 0;
      f.native.launchctl = args => {
        if (args[0] === "list" && ++inventories === 2 && changed) {
          f.disabled.delete(plan.service);
          const current = buildWhatsappDrainSchedulerPlan(f.manifestPath, f.native);
          f.loaded.set(plan.service, { path: plan.plistPath, args: current.programArguments });
        }
        return nativeLaunch(args);
      };
      let failure;
      try { await cmdUpdate(f.manifestPath, f.options); } catch (error) { failure = error; }
      assert.ok(inventories >= 2, "both arms reached final inventory");
      if (changed) {
        assert.match(failure?.message ?? "", /COULD NOT MOVE/);
        assert.equal(f.finish.length, 0);
      } else assert.ifError(failure);
    } finally { f.close(); }
  }
});

macTest("an installed daily job with imports off reports a moved runtime", async () => {
  const f = fixture();
  try {
    f.m.operations.daily_refresh = { enabled: false, timezone: "UTC" };
    writeFileSync(f.manifestPath, JSON.stringify(f.m), { mode: 0o600 });
    const plan = { identity: { id: "v1-0123456789abcdef", principal: `uid:${uid}` },
      manifest_path: f.manifestPath, platform: "darwin", enabled: false, ready: true, sources: [],
      cron: "0 9 * * *", timezone: "UTC", max_runtime_minutes: 45,
      manifest_path_hash: "sha256:path", manifest_content_hash: "sha256:content", source_plan_hash: "sha256:sources" };
    const old = buildDailyRefreshDefinition(plan, { platform: "darwin", nodePath: process.execPath,
      brainPath: join(f.home, "old", "brain.mjs"), runnerPath: join(f.home, "old", "daily-refresh-run.mjs") });
    let state = { exists: true, owned: true, enabled: false, definition: old };
    let installs = 0;
    f.options.dailyRefreshOptions.planDailyRefresh = async () => plan;
    f.options.dailyRefreshOptions.schedulerAdapter = {
      read: () => state,
      setEnabled: (_identity, enabled) => { state = { ...state, enabled }; },
      install: definition => { installs++; state = { exists: true, owned: true, enabled: false, definition }; },
    };
    await cmdUpdate(f.manifestPath, f.options);
    assert.equal(installs, 1, "the reviewed daily reconcile installed a new definition");
    assert.equal(state.enabled, false);
    assert.notEqual(state.definition.definition_hash, old.definition_hash);
    assert.equal(f.reports.flat().find(row => row.kind === "daily")?.state, "moved");
  } finally { f.close(); }
});

macTest("update rebind and a current retry do not trigger load-time data work", async () => {
  const f = fixture();
  try {
    const { plan } = curated(f, true);
    for (let attempt = 0; attempt < 2; attempt++) {
      await cmdUpdate(f.manifestPath, f.options);
      assert.equal(f.upgrades(), attempt + 1);
      assert.equal(f.loaded.has(plan.service), true);
      assert.equal(f.starts.length, 0);
    }
    assert.equal(f.calls.filter(call => call[0] === "bootstrap").length, 2, "both update registrations reached native loading");
  } finally { f.close(); }
});

macTest("partial pause restores the original job or retains a receipt for a clean retry", async () => {
  for (const failRestore of [false, true]) {
    const f = fixture();
    try {
      const { plan } = curated(f, false);
      const nativeLaunch = f.native.launchctl;
      let stopFailed = false, restoringBlocked = failRestore, enableAttempts = 0;
      f.native.launchctl = args => {
        if (args[0] === "bootout" && !stopFailed) {
          stopFailed = true;
          return { status: 5, stderr: "synthetic pause refusal" };
        }
        if (args[0] === "enable") {
          enableAttempts++;
          if (restoringBlocked) return { status: 5, stderr: "synthetic restore refusal" };
        }
        return nativeLaunch(args);
      };
      await assert.rejects(cmdUpdate(f.manifestPath, f.options));
      assert.equal(stopFailed, true, "pause reached the native mutation");
      assert.ok(enableAttempts > 0, "recovery attempted the partially changed entry");
      assert.equal(f.upgrades(), 0);
      assert.equal(f.loaded.has(plan.service), true);
      assert.equal(f.disabled.has(plan.service), failRestore);
      const receiptOptions = { home: f.home, manifestPath: f.manifestPath, platform: "darwin", machineLockRoot: join(f.home, "machine-locks") };
      const receipt = readDailyRefreshUpdateTransaction(f.dailyPlan.identity, receiptOptions);
      if (failRestore) {
        assert.equal(receipt.phase, "recovery_required");
        assert.equal(receipt.remote_mutation_may_have_started, false);
        assert.equal(receipt.legacy_snapshots.length, 1);
        restoringBlocked = false;
        await cmdUpdate(f.manifestPath, f.options);
        assert.equal(f.upgrades(), 1);
        assert.equal(f.disabled.has(plan.service), false);
        assert.equal(readDailyRefreshUpdateTransaction(f.dailyPlan.identity, receiptOptions), null);
        assert.equal(f.finish.length, 1);
      } else assert.equal(receipt, null, "exact restoration permits clearing the receipt");
    } finally { f.close(); }
  }
});

for (const defect of ["missing", "unloaded", "dead-node", "older-runner", "duplicate-label"]) {
  macTest(`update repairs owned Messages ${defect} and rollback restores exact saved files`, async () => {
    const f = imessageFixture("0.4.46");
    try {
      const plan = buildImessageSchedulerPlan(f.manifestPath, { ...f.native, nodePath: process.execPath });
      let args = [...plan.programArguments];
      if (defect === "dead-node") args[0] = join(f.home, "removed-node", "node");
      if (defect === "older-runner") args = args.slice(0, -2);
      const old = { ...plan, programArguments: args };
      const original = renderLaunchAgentPlist(old) + "\n<!-- exact rollback bytes -->\n";
      f.installFile(old, original);
      if (defect === "missing") rmSync(plan.plistPath);
      if (["missing", "unloaded"].includes(defect)) f.loaded.delete(plan.service);
      const duplicate = join(dirname(plan.plistPath), "previous-messages.plist");
      if (defect === "duplicate-label") writeFileSync(duplicate, original, { mode: 0o600 });
      const snapshot = captureInstalledSchedulerDefinition(f.manifestPath, {
        ...f.native, spec: IMESSAGE_SCHEDULER_SPEC, repairOwned: true,
      });
      const mutateBefore = f.calls.filter(call => ["disable", "bootout", "bootstrap"].includes(call[0])).length;
      assert.equal(mutateBefore, 0, "capture saves bytes before any native mutation");
      await cmdUpdate(f.manifestPath, f.options);
      assert.equal(f.upgrades(), 1, "repair reached the remote update boundary");
      assert.equal(f.finish.length, 1, "update reached its completion report");
      assert.equal(parsePlist(readFileSync(plan.plistPath)).ProgramArguments[0], imessageRuntimePath(f.home));
      assert.equal(f.loaded.has(plan.service), true, "enabled source is loaded even when its old job was missing or unloaded");
      assert.equal(existsSync(duplicate), false, "one canonical definition remains");
      const history = join(f.home, ".brain", "daily-update-transactions", "history");
      const saved = JSON.parse(readFileSync(join(history, readdirSync(history)[0]))).legacy_snapshots[0].snapshot;
      assert.deepEqual(saved.savedDefinitions, snapshot.savedDefinitions, "completion retains exact rollback bytes on disk");
      const restored = restoreScheduler(f.manifestPath, saved, { ...f.native, spec: IMESSAGE_SCHEDULER_SPEC, repairOwned: true });
      assert.equal(restored.verified, true, "product rollback read back restored files and native state");
      assert.equal(f.loaded.has(plan.service), !["missing", "unloaded"].includes(defect));
      if (defect === "missing") assert.equal(existsSync(plan.plistPath), false);
      else assert.equal(readFileSync(plan.plistPath, "utf8"), original);
      if (defect === "duplicate-label") assert.equal(readFileSync(duplicate, "utf8"), original);
    } finally { f.close(); }
  });
}

for (const defect of ["foreign-label", "foreign-manifest"]) macTest(`update preserves ${defect} without starting changes`, async () => {
  const f = imessageFixture("0.4.46");
  try {
    const plan = buildImessageSchedulerPlan(f.manifestPath, { ...f.native, nodePath: process.execPath });
    const changed = { ...plan, ...(defect === "foreign-label" ? { label: "unrelated.job" } : {
      programArguments: plan.programArguments.map(arg => arg === f.manifestPath ? join(f.home, "other.json") : arg),
    }) };
    const bytes = renderLaunchAgentPlist(changed);
    f.installFile(changed, bytes);
    await assert.rejects(cmdUpdate(f.manifestPath, f.options), error => {
      assert.match(error.message, /Ask your installer to review the other app's refresh setting before updating your Brain\./u);
      assert.equal(error.ownerMessage, error.message, "the public CLI can render this stop as one actionable sentence");
      return true;
    });
    assert.ok(f.calls.some(call => call[0] === "print" && call[1] === plan.service), "ownership decision was reached");
    assert.equal(f.upgrades(), 0);
    assert.equal(f.calls.some(call => ["disable", "enable", "bootout", "bootstrap"].includes(call[0])), false);
    assert.equal(readFileSync(plan.plistPath, "utf8"), bytes);
  } finally { f.close(); }
});

macTest("update refuses a redirected LaunchAgents folder before changing any job", async () => {
  const f = imessageFixture("0.4.46");
  try {
    const plan = buildImessageSchedulerPlan(f.manifestPath, { ...f.native, nodePath: process.execPath });
    const bytes = renderLaunchAgentPlist(plan);
    f.installFile(plan, bytes);
    const directory = dirname(plan.plistPath);
    renameSync(directory, join(f.home, "other-jobs"));
    symlinkSync("../other-jobs", directory);
    await assert.rejects(cmdUpdate(f.manifestPath, f.options), /Ask your installer to review the other app's refresh setting/u);
    assert.equal(f.upgrades(), 0);
    assert.equal(f.calls.some(call => ["disable", "enable", "bootstrap", "bootout"].includes(call[0])), false);
    assert.ok(f.calls.some(call => call[0] === "print" && call[1] === plan.service));
    assert.equal(readFileSync(plan.plistPath, "utf8"), bytes);
  } finally { f.close(); }
});

test("update saves and restores an owned binary plist byte for byte", { skip: process.platform !== "darwin" }, async () => {
  const f = imessageFixture("0.4.46");
  try {
    const plan = buildImessageSchedulerPlan(f.manifestPath, { ...f.native, nodePath: process.execPath });
    const binary = childProcess.spawnSync("/usr/bin/plutil", ["-convert", "binary1", "-o", "-", "--", "-"], {
      input: renderLaunchAgentPlist(plan), env: { LC_ALL: "C" },
    });
    assert.equal(binary.status, 0, "native plist serializer reached the binary case");
    assert.equal(binary.stdout.subarray(0, 8).toString(), "bplist00");
    f.installFile(plan, binary.stdout);
    f.loaded.delete(plan.service);
    let binaryParses = 0;
    f.native.parseInstalledPlist = bytes => {
      if (!bytes.subarray(0, 8).equals(Buffer.from("bplist00"))) return parsePlist(bytes);
      binaryParses++;
      const result = childProcess.spawnSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", "--", "-"], { input: bytes, env: { LC_ALL: "C" } });
      assert.equal(result.status, 0);
      return JSON.parse(result.stdout.toString());
    };
    const snapshot = captureInstalledSchedulerDefinition(f.manifestPath, { ...f.native, spec: IMESSAGE_SCHEDULER_SPEC, repairOwned: true });
    await cmdUpdate(f.manifestPath, f.options);
    assert.equal(f.upgrades(), 1);
    assert.ok(binaryParses > 0, "the real binary bytes reached installed-definition parsing");
    assert.equal(restoreScheduler(f.manifestPath, snapshot, { ...f.native, spec: IMESSAGE_SCHEDULER_SPEC }).verified, true);
    assert.deepEqual(readFileSync(plan.plistPath), binary.stdout);
  } finally { f.close(); }
});

macTest("update does not invent a missing legacy provider job beside its daily owner", async () => {
  const f = fixture();
  try {
    f.m.corpora = { slack: { enabled: true } };
    writeFileSync(f.manifestPath, JSON.stringify(f.m), { mode: 0o600 });
    await cmdUpdate(f.manifestPath, f.options);
    assert.equal(f.upgrades(), 1, "the provider case reached the update boundary");
    assert.ok(f.calls.some(call => call[0] === "print" && call[1].endsWith(".slack-ingest")), "the missing legacy job was inspected");
    assert.equal(f.calls.some(call => call[0] === "bootstrap"), false, "daily-owned providers must not acquire a competing legacy runner");
  } finally { f.close(); }
});

for (const shape of ["missing-enabled", "missing-source-key"]) macTest(`update preserves a working legacy Messages job with ${shape}`, async () => {
  const f = imessageFixture("0.4.46");
  try {
    const plan = buildImessageSchedulerPlan(f.manifestPath, { ...f.native, nodePath: process.execPath });
    f.installFile(plan, renderLaunchAgentPlist(plan));
    assert.equal(f.loaded.has(plan.service), true, "the legacy job starts installed and working");
    const originalPlist = readFileSync(plan.plistPath);
    const originalLoaded = structuredClone(f.loaded.get(plan.service));
    if (shape === "missing-enabled") delete f.m.corpora.imessage.enabled;
    else delete f.m.corpora.imessage;
    writeFileSync(f.manifestPath, JSON.stringify(f.m), { mode: 0o600 });
    const originalManifest = readFileSync(f.manifestPath);
    await cmdUpdate(f.manifestPath, f.options);
    assert.equal(f.upgrades(), 1, "legacy repair reached remote dispatch");
    assert.equal(f.finish.length, 1, "final scheduler acceptance completed");
    assert.equal(existsSync(plan.plistPath), true, "missing opt-in evidence is not an explicit off choice");
    assert.equal(f.loaded.has(plan.service), true);
    assert.equal(f.disabled.has(plan.service), false);
    const row = f.reports.flat().find(row => row.kind === "imessage-capture");
    if (shape === "missing-enabled") {
      assert.ok(f.calls.some(call => call[0] === "bootout" && call[1] === plan.service), "the owned job reached the pause decision");
      assert.equal(parsePlist(readFileSync(plan.plistPath)).ProgramArguments[0], imessageRuntimePath(f.home));
      assert.ok(f.calls.some(call => call[0] === "bootstrap" && call[2] === plan.plistPath), "the job was rebound before completion");
      assert.equal(JSON.parse(readFileSync(f.manifestPath)).corpora.imessage.enabled, true);
      assert.deepEqual(row.manifestMigrated, ["imessage"]);
      assert.deepEqual(readFileSync(row.manifestBackup), originalManifest, "migration retained an exact manifest backup");
      assert.equal(buildImessageSchedulerPlan(f.manifestPath, f.native).programArguments[0], imessageRuntimePath(f.home), "the scheduled runtime still accepts the persisted manifest");
      const history = join(f.home, ".brain", "daily-update-transactions", "history");
      const saved = JSON.parse(readFileSync(join(history, readdirSync(history)[0]))).legacy_snapshots[0].snapshot;
      assert.deepEqual(saved.manifestMigrated, ["imessage"], "the durable update receipt records the migration");
    } else {
      assert.ok(f.calls.some(call => call[0] === "print" && call[1] === plan.service), "the kept job reached ownership and loaded-state inspection");
      assert.ok(f.calls.every(call => !["disable", "enable", "bootstrap", "bootout"].includes(call[0])), "an unconfigured source never reaches a scheduler mutation");
      assert.deepEqual(readFileSync(plan.plistPath), originalPlist, "the plist and its label are untouched");
      assert.deepEqual(f.loaded.get(plan.service), originalLoaded, "the loaded label and arguments are untouched");
      assert.deepEqual(readFileSync(f.manifestPath), originalManifest, "no source configuration is invented");
      assert.equal(row.state, "kept as is");
      assert.match(f.finish[0], /iMessage capture schedule kept as is/);
    }
  } finally { f.close(); }
});

for (const shape of ["unloaded", "explicit-null"]) macTest(`legacy enablement migration does not infer ON for ${shape}`, async () => {
  const f = imessageFixture("0.4.46");
  try {
    const plan = buildImessageSchedulerPlan(f.manifestPath, { ...f.native, nodePath: process.execPath });
    f.installFile(plan, renderLaunchAgentPlist(plan));
    if (shape === "unloaded") { f.loaded.delete(plan.service); delete f.m.corpora.imessage.enabled; }
    else f.m.corpora.imessage.enabled = null;
    writeFileSync(f.manifestPath, JSON.stringify(f.m), { mode: 0o600 });
    const original = readFileSync(f.manifestPath);
    await assert.rejects(cmdUpdate(f.manifestPath, f.options), /COULD NOT MOVE/);
    assert.equal(f.upgrades(), 1, "the non-migration control reached remote dispatch and normal enabled-only planning");
    assert.equal(f.finish.length, 0);
    assert.deepEqual(readFileSync(f.manifestPath), original, "only an omitted flag on a loaded owner can migrate");
    assert.equal(readdirSync(f.home).some(name => name.includes("before-update-scheduler-enable")), false);
    assert.ok(f.calls.some(call => call[0] === "print" && call[1] === plan.service));
  } finally { f.close(); }
});

macTest("legacy enablement migration rolls back a failed manifest write and restores the running job", async () => {
  const f = imessageFixture("0.4.46");
  try {
    const plan = buildImessageSchedulerPlan(f.manifestPath, { ...f.native, nodePath: process.execPath });
    const bytes = renderLaunchAgentPlist(plan);
    f.installFile(plan, bytes);
    delete f.m.corpora.imessage.enabled;
    writeFileSync(f.manifestPath, JSON.stringify(f.m), { mode: 0o600 });
    const original = readFileSync(f.manifestPath);
    let writes = 0;
    f.options.dailyRefreshOptions.manifestWriteOptions = { syncDirectory: () => { writes++; throw new Error("synthetic manifest sync failure"); } };
    await assert.rejects(cmdUpdate(f.manifestPath, f.options), /synthetic manifest sync failure/);
    assert.ok(writes > 0, "the real manifest transaction reached its post-rename boundary");
    assert.equal(f.upgrades(), 0, "a failed migration cannot dispatch the remote update");
    assert.equal(f.finish.length, 0);
    assert.deepEqual(readFileSync(f.manifestPath), original);
    assert.equal(readFileSync(plan.plistPath, "utf8"), bytes);
    assert.equal(f.loaded.has(plan.service), true);
    assert.equal(f.disabled.has(plan.service), false);
  } finally { f.close(); }
});

macTest("an unconfigured legacy job stays untouched when remote dispatch fails", async () => {
  const f = imessageFixture("0.4.46");
  try {
    const plan = buildImessageSchedulerPlan(f.manifestPath, { ...f.native, nodePath: process.execPath });
    const bytes = renderLaunchAgentPlist(plan);
    f.installFile(plan, bytes);
    delete f.m.corpora.imessage;
    writeFileSync(f.manifestPath, JSON.stringify(f.m), { mode: 0o600 });
    let dispatches = 0;
    f.options.cmdUpgrade = async () => { dispatches++; throw new Error("synthetic dispatch failure"); };
    await assert.rejects(cmdUpdate(f.manifestPath, f.options), /synthetic dispatch failure/);
    assert.equal(dispatches, 1);
    assert.equal(f.finish.length, 0);
    assert.ok(f.calls.some(call => call[0] === "print" && call[1] === plan.service));
    assert.ok(f.calls.every(call => !["disable", "enable", "bootstrap", "bootout"].includes(call[0])));
    assert.equal(readFileSync(plan.plistPath, "utf8"), bytes);
    assert.equal(f.loaded.has(plan.service), true);
    assert.equal(f.disabled.has(plan.service), false);
  } finally { f.close(); }
});

macTest("update retires an owned Messages plist when the manifest has capture off, retaining exact rollback", async () => {
  const f = imessageFixture("0.4.46");
  try {
    const plan = buildImessageSchedulerPlan(f.manifestPath, { ...f.native, nodePath: process.execPath });
    const bytes = renderLaunchAgentPlist(plan) + "\n<!-- preserve disabled-source bytes -->\n";
    f.installFile(plan, bytes);
    f.m.corpora.imessage.enabled = false;
    writeFileSync(f.manifestPath, JSON.stringify(f.m), { mode: 0o600 });
    await cmdUpdate(f.manifestPath, f.options);
    assert.equal(f.upgrades(), 1, "disabled-source repair reached remote dispatch");
    assert.equal(f.finish.length, 1);
    assert.equal(existsSync(plan.plistPath), false);
    assert.equal(f.loaded.has(plan.service), false);
    assert.equal(f.disabled.has(plan.service), true);
    const history = join(f.home, ".brain", "daily-update-transactions", "history");
    const saved = JSON.parse(readFileSync(join(history, readdirSync(history)[0]))).legacy_snapshots[0].snapshot;
    assert.equal(restoreScheduler(f.manifestPath, saved, { ...f.native, spec: IMESSAGE_SCHEDULER_SPEC }).verified, true);
    assert.equal(readFileSync(plan.plistPath, "utf8"), bytes);
  } finally { f.close(); }
});

macTest("loaded Messages job without a plist gives an owner action before update mutation", async () => {
  const f = imessageFixture("0.4.46");
  try {
    const plan = buildImessageSchedulerPlan(f.manifestPath, { ...f.native, nodePath: process.execPath });
    f.installFile(plan, renderLaunchAgentPlist(plan));
    unlinkSync(plan.plistPath);
    await assert.rejects(cmdUpdate(f.manifestPath, f.options), error => {
      assert.equal(error.ownerChecklist, true);
      assert.equal(error.ownerMessage, 'Messages capture needs a check; say "Help with my Brain", then retry the update.');
      return true;
    });
    assert.ok(f.calls.some(call => call[0] === "print" && call[1] === plan.service), "missing-plist decision reached");
    assert.equal(f.upgrades(), 0);
    assert.ok(f.loaded.has(plan.service));
    assert.ok(f.calls.every(call => ["print", "list", "print-disabled"].includes(call[0])));
  } finally { f.close(); }
});

macTest("a second Messages label for this manifest stops before any writer is paused", async () => {
  const f = imessageFixture("0.4.46");
  try {
    const plan = buildImessageSchedulerPlan(f.manifestPath, { ...f.native, nodePath: process.execPath });
    f.installFile(plan, renderLaunchAgentPlist(plan));
    const duplicate = { ...plan, label: `${plan.label}-old`, service: `${plan.service}-old`, plistPath: plan.plistPath.replace(".plist", "-old.plist") };
    f.installFile(duplicate, renderLaunchAgentPlist(duplicate));
    let parses = 0;
    f.options.dailyRefreshOptions.legacySchedulerOptions.parseInstalledPlist = bytes => { parses++; return parsePlist(bytes); };
    await assert.rejects(cmdUpdate(f.manifestPath, f.options), error => {
      assert.equal(error.code, "UPDATE_SCHEDULERS_INCOMPLETE");
      assert.equal(error.ownerChecklist, true);
      assert.match(error.ownerMessage, /Help with my Brain/);
      return true;
    });
    assert.ok(parses >= 2, "both saved Messages definitions reached inspection");
    assert.equal(f.upgrades(), 0);
    assert.ok(f.loaded.has(plan.service) && f.loaded.has(duplicate.service));
    assert.ok(f.calls.every(call => ["print", "list", "print-disabled"].includes(call[0])));
  } finally { f.close(); }
});

for (const spelling of ["alias", "case", "trailing-slash"]) test(`Messages runtime update accepts the same home via ${spelling}`, { skip: process.platform === "win32" || (spelling === "case" && process.platform !== "darwin") }, async () => {
  const f = imessageFixture();
  try {
    installImessageScheduler(f.manifestPath, { ...f.native, registrationOnly: true });
    let home = f.home;
    if (spelling === "alias") { home = join(f.home, "alias-home"); symlinkSync(".", home, "dir"); }
    if (spelling === "case") {
      home = join(dirname(f.home), basename(f.home).toUpperCase());
      assert.equal(statSync(home).ino, statSync(f.home).ino, "case spelling identifies the same directory");
    }
    if (spelling === "trailing-slash") home += "/";
    f.options.dailyRefreshOptions.legacySchedulerOptions.home = home;
    await cmdUpdate(f.manifestPath, f.options);
    assert.equal(f.upgrades(), 1, "alias capture reached the real update decision");
    assert.ok(f.calls.some(call => call[0] === "print"));
  } finally { f.close(); }
});

for (const spelling of ["runtime alias", "loaded plist alias"]) macTest(`owned Messages repair preserves ${spelling} and exact rollback`, async () => {
  const f = imessageFixture();
  try {
    const plan = installImessageScheduler(f.manifestPath, { ...f.native, registrationOnly: true });
    const alias = join(f.home, "same-home");
    symlinkSync(".", alias, "dir");
    const old = { ...plan, programArguments: plan.programArguments.map((arg, index) =>
      spelling === "runtime alias" && index === 0 ? alias + arg.slice(f.home.length) : arg) };
    const bytes = renderLaunchAgentPlist(old) + "\n<!-- exact alias rollback -->\n";
    f.installFile(old, bytes);
    if (spelling === "loaded plist alias") f.loaded.get(plan.service).path = alias + plan.plistPath.slice(f.home.length);
    let parses = 0;
    f.native.parseInstalledPlist = input => { parses++; return parsePlist(input); };
    const snapshot = captureInstalledSchedulerDefinition(f.manifestPath, { ...f.native,
      spec: IMESSAGE_SCHEDULER_SPEC, repairOwned: true });
    assert.ok(parses > 0, "the real repair parser inspected the saved definition");
    assert.equal(snapshot.wasLoaded, true);
    assert.equal(snapshot.loadedPath, plan.plistPath, "rollback retains the inspected saved file's identity");
    await cmdUpdate(f.manifestPath, f.options);
    assert.equal(f.upgrades(), 1, "alias ownership reached the real update boundary");
    assert.equal(f.loaded.has(plan.service), true);
    assert.equal(restoreScheduler(f.manifestPath, snapshot, { ...f.native, spec: IMESSAGE_SCHEDULER_SPEC }).verified, true);
    assert.equal(readFileSync(plan.plistPath, "utf8"), bytes);
    assert.deepEqual(f.loaded.get(plan.service).args, old.programArguments);
  } finally { f.close(); }
});

macTest("unsupported Node stops update before discovery and an accepted runtime reaches upgrade", async () => {
  const f = imessageFixture("0.4.46");
  try {
    let checks = 0, discoveries = 0;
    const discover = f.options.discoverInstalledManifest;
    f.options.discoverInstalledManifest = (...args) => { discoveries++; return discover(...args); };
    await assert.rejects(cmdUpdate(f.manifestPath, { ...f.options,
      nodeCheck: () => { checks++; return { status: "fail" }; },
    }), error => {
      assert.equal(error.code, "NODE_VERSION_UNSUPPORTED");
      assert.equal(error.ownerChecklist, true);
      assert.match(error.ownerMessage, /Help with my Brain/);
      return true;
    });
    assert.equal(checks, 1, "unsupported runtime decision reached");
    assert.equal(discoveries, 0);
    assert.equal(f.upgrades(), 0);
    assert.deepEqual(f.calls, []);
    const outcome = join(f.home, "private-outcome.json");
    const priorBinding = process.env.BRAIN_PRIVATE_UPDATE_BINDING;
    const priorOutcome = process.env.BRAIN_PRIVATE_UPDATE_OUTCOME;
    try {
      process.env.BRAIN_PRIVATE_UPDATE_BINDING = JSON.stringify({ target: "a".repeat(64), fingerprint: "b".repeat(64) });
      process.env.BRAIN_PRIVATE_UPDATE_OUTCOME = outcome;
      await assert.rejects(cmdUpdate(f.manifestPath, { ...f.options, nodeCheck: () => ({ status: "fail" }) }),
        error => error.code === "NODE_VERSION_UNSUPPORTED");
      assert.equal(JSON.parse(readFileSync(outcome, "utf8")).remote, "not_started",
        "the private parent can prove runtime/schedule restoration is authorized");
      assert.equal(discoveries, 0);
      assert.equal(f.upgrades(), 0);
    } finally {
      if (priorBinding === undefined) delete process.env.BRAIN_PRIVATE_UPDATE_BINDING;
      else process.env.BRAIN_PRIVATE_UPDATE_BINDING = priorBinding;
      if (priorOutcome === undefined) delete process.env.BRAIN_PRIVATE_UPDATE_OUTCOME;
      else process.env.BRAIN_PRIVATE_UPDATE_OUTCOME = priorOutcome;
    }
    await cmdUpdate(f.manifestPath, { ...f.options, nodeCheck: () => { checks++; return { status: "ok" }; } });
    assert.equal(checks, 2);
    assert.equal(f.upgrades(), 1, "accepted-runtime control reaches upgrade");
  } finally { f.close(); }
});
