import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { withBrainLifecycleLockWait } from "../operations/brain-lifecycle-lock.mjs";
import { clearDailyRefreshUpdateTransaction, createNativeDailyRefreshAdapter, readDailyRefreshUpdateTransaction, writeDailyRefreshUpdateTransaction } from "../operations/daily-refresh-scheduler.mjs";
import { mayRunUpdateAgain } from "../operations/patient-update-reads.mjs";
import { preparePendingUpdateRecovery, renewPendingUpdateRecovery, runPendingUpdateRecovery, runSavedUpdateRecovery, updateRecoveryIdentity, wakePendingUpdateRecovery } from "../operations/pending-update-recovery.mjs";
import { isolatedLifecycleOptions, memoryRecoveryScheduler } from "./fixtures/isolated-update-schedulers.mjs";

const MINUTE = 60_000;
const busy = () => Object.assign(new Error("in use"), { code: "brain_lifecycle_busy", retryable: true });
const identity = { id: "v1-1234567890abcdef", principal: "sid:S-1-5-21-101-202-303-1001" };

test("only a busy lease, never a refusal, deserves another look", async () => {
  assert.equal(mayRunUpdateAgain(busy()), true);
  assert.equal(mayRunUpdateAgain(new Error("wait", { cause: busy() })), true);
  assert.equal(mayRunUpdateAgain(Object.assign(new Error(), { supportCode: "SAFETY_REVIEW_REQUIRED", cause: busy() })), false);
  assert.equal(mayRunUpdateAgain({ code: "brain_lifecycle_unsafe" }), false);
  const pending = { snapshot: {} };
  let tries = 0, clock = 0, record = pending;
  const options = { identity, triesAgain: true, readTransaction: () => record, retryNow: () => clock,
    withLock: async settings => { assert.equal(settings.waitMs, 55_000); tries++; throw busy(); },
    retrySleep: async ms => { assert.equal(ms, 10 * MINUTE); clock += ms; if (tries === 3) record = null; } };
  assert.deepEqual(await runPendingUpdateRecovery("fixture", options), { recovered: false });
  assert.equal(tries, 3);
  record = pending;
  await assert.rejects(runPendingUpdateRecovery("fixture", { ...options, withLock: async () => {
    throw new Error("refused");
  }, retrySleep: () => assert.fail("must stop") }), /refused/);
});

function fixture(t, platform) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "update watch ")));
  t.after(() => rmSync(home, { force: true, recursive: true }));
  const manifestPath = join(home, "brain.manifest.json");
  writeFileSync(manifestPath, JSON.stringify({ brain: { domain: "fixture.example.invalid" } }));
  const plan = { identity: platform === "darwin" ? { ...identity, principal: "uid:501" } : identity,
    manifest_path: manifestPath, manifest_path_hash: "sha256:path", manifest_content_hash: "sha256:content",
    source_plan_hash: "sha256:sources", cron: "0 9 * * *", timezone: "UTC" };
  const scheduler = memoryRecoveryScheduler();
  const lifecycle = isolatedLifecycleOptions(home, { platform: process.platform, manifestPath });
  const actor = preparePendingUpdateRecovery(plan, { ...lifecycle, ...scheduler, platform });
  const task = scheduler.adapter.read(updateRecoveryIdentity(plan.identity)).definition;
  return { home, plan, manifestPath, lifecycle, actor, task, scheduler };
}

test("the saved Windows job checks every ten minutes, including after sign-in, without waking the PC", t => {
  const { task, actor } = fixture(t, "win32");
  assert.equal(task.native_contract.repetition_interval, "PT10M");
  assert.equal(task.native_contract.logon_trigger.user_id, identity.principal.slice(4));
  assert.equal(task.native_contract.wake_to_run, false);
  assert.equal(task.native_contract.multiple_instances_policy, "IgnoreNew");
  assert.doesNotMatch(readFileSync(actor.entry, "utf8"), /retry automatically at the next scheduled run/);
});

test("a Windows tick waits for the next trigger while busy and retires only the exact finished task", async t => {
  const { manifestPath, actor, scheduler, task } = fixture(t, "win32");
  const { adapter } = scheduler;
  const saved = adapter.read(task.identity);
  let removed = 0;
  adapter.remove = (id, { expected }) => {
    assert.deepEqual(id, task.identity);
    assert.equal(expected, saved);
    removed++;
    adapter.read = () => null;
  };
  const options = { identity, adapter, platform: "win32", triesAgain: true, entry: actor.entry,
    task: { hash: task.definition_hash, native: task.native_definition_hash },
    retrySleep: () => assert.fail("the Windows trigger supplies the wait"),
    readTransaction: () => null, withLock: async () => { throw busy(); } };
  await runSavedUpdateRecovery(manifestPath, options);
  assert.equal(removed, 0);
  options.withLock = async (_settings, fn) => fn({ assertOwned() {} });
  saved.definition = { ...task, native_definition_hash: "changed" };
  await runSavedUpdateRecovery(manifestPath, options);
  assert.equal(removed, 0);
  saved.definition = task;
  await runSavedUpdateRecovery(manifestPath, options);
  assert.equal(removed, 1);
});

test("an early RunAtLoad sees the receipt later, and a real failure rests before the next start tries again", async t => {
  const { manifestPath, actor, plan } = fixture(t, "darwin");
  let pending = null, updates = 0;
  let clock = Date.parse("2026-12-25T16:00:00Z");
  const options = { identity: plan.identity, platform: "darwin", triesAgain: true, entry: actor.entry,
    readTransaction: () => pending, retryNow: () => clock,
    withLock: async (_settings, fn) => { if (!pending) throw busy(); return fn({ assertOwned() {} }); },
    retrySleep: async ms => {
      assert.equal(ms, 10 * MINUTE);
      pending = { snapshot: {}, recovery: actor };
    },
    brainModule: { cmdUpdate: async () => { updates++; throw new Error("private refusal"); } } };
  assert.equal(await runSavedUpdateRecovery(manifestPath, options), 1);
  assert.equal(readFileSync(join(actor.entry, "../stopped.txt"), "utf8").split("\n")[0], "The update did not finish. This computer will try again by itself.");
  clock += 19 * MINUTE;
  assert.equal(await runSavedUpdateRecovery(manifestPath, options), 1);
  assert.equal(updates, 1);
  assert.ok(pending);
  clock += MINUTE;
  assert.equal(await runSavedUpdateRecovery(manifestPath, options), 1);
  assert.equal(updates, 2);
});

// A practice updater publishes each real receipt and holds the real OS lease
// until killed. Run the saved recovery copy with a fake remote and timer.
// On a Windows host use NTFS for the lease in both scheduler paths.
const childCode = [
  'import { acquireBrainLifecycleLock } from "./operations/brain-lifecycle-lock.mjs";',
  'import { writeDailyRefreshUpdateTransaction } from "./operations/daily-refresh-scheduler.mjs";',
  'const { plan, lifecycle, receipt } = JSON.parse(process.argv[1]);',
  'const lock = acquireBrainLifecycleLock({ ...lifecycle, operation: "update" });',
  'writeDailyRefreshUpdateTransaction({ plan, snapshot: { identity: plan.identity }, ...receipt }, lifecycle);',
  'lock.assertOwned(); console.log("ready"); setInterval(() => lock.assertOwned(), 1000);',
].join("\n");

for (const platform of ["win32", "darwin"]) for (const [stage, receipt] of Object.entries({
  preparing: { phase: "preparing" },
  paused: { phase: "paused" },
  dispatch: { phase: "paused", remoteMutationMayHaveStarted: true },
  schedule: { phase: "recovery_required", remoteMutationMayHaveStarted: true,
    reconciliation: { daily_definition: "verified", source_expectations: "pending" } },
  finish: { phase: "recovery_required", remoteMutationMayHaveStarted: true,
    reconciliation: { daily_definition: "verified", source_expectations: "verified" } },
})) test(platform + " recovers a process killed at " + stage + " once, within 15 minutes", async t => {
  const { manifestPath, plan, lifecycle, actor, task } = fixture(t, platform);
  if (platform === "darwin") assert.equal(task.native_contract.run_at_load, true);
  const saved = await import(pathToFileURL(join(actor.entry, "../operations/pending-update-recovery.mjs")));
  const child = spawn(process.execPath, ["--input-type=module", "-e", childCode, JSON.stringify({ plan, lifecycle, receipt })],
    { cwd: new URL("../", import.meta.url), windowsHide: true, stdio: ["ignore", "pipe", "inherit"] });
  const exited = once(child, "exit");
  t.after(async () => { if (child.exitCode === null && !child.signalCode) child.kill(); await exited; });
  await Promise.race([once(child.stdout, "data"), exited.then(() => { throw new Error("practice updater exited early"); })]);
  const readTransaction = () => readDailyRefreshUpdateTransaction(plan.identity, lifecycle);
  const id = readTransaction().transaction_id;
  let elapsed = 0, runs = 0;
  const settings = { ...lifecycle, platform, identity: plan.identity, triesAgain: true, waitMs: 0,
    readTransaction, lifecycleLockOptions: lifecycle, retryNow: () => elapsed,
    retrySleep: async ms => {
      assert.equal(ms, 10 * MINUTE);
      assert.equal(runs, 0);
      assert.equal(readTransaction().transaction_id, id);
      child.kill("SIGKILL");
      await exited;
      elapsed += ms;
    },
    brainModule: { cmdUpdate: async (_path, options) => {
      options.assertOwned();
      assert.equal(++runs, 1);
      assert.equal(readTransaction().transaction_id, id);
      await assert.rejects(withBrainLifecycleLockWait({ ...lifecycle, operation: "update", waitMs: 0 },
        () => assert.fail("second writer entered")), { code: "brain_lifecycle_busy" });
      options.assertOwned();
      clearDailyRefreshUpdateTransaction(plan.identity, lifecycle);
    } } };
  assert.equal((await saved.runPendingUpdateRecovery(manifestPath, settings)).recovered, true);
  assert.equal(runs, 1);
  assert.ok(elapsed > 0 && elapsed <= 15 * MINUTE);
  assert.equal(readTransaction(), null);
  assert.deepEqual(await saved.runPendingUpdateRecovery(manifestPath, settings), { recovered: false });
});

test("the healthy Mac helper retires only its own loaded entry, after giving up the lease", async t => {
  const { mkdirSync, existsSync } = await import("node:fs");
  const { createNativeDailyRefreshAdapter } = await import("../operations/daily-refresh-scheduler.mjs");
  const { home, plan, manifestPath, actor, task } = fixture(t, "darwin");
  const directory = join(home, "Library", "LaunchAgents");
  mkdirSync(directory, { recursive: true });
  const file = join(directory, task.name + ".plist");
  writeFileSync(file, task.serialized);
  let pid = process.pid + 1, stops = 0, reads = 0, held = false, loaded = true;
  const args = task.native_contract.arguments;
  const adapter = createNativeDailyRefreshAdapter({ home, platform: "darwin", uid: 501, spawn: (_command, call) => {
    if (call[0] === "print-disabled") return { status: 0, stdout: "" };
    assert.equal(call[1], "gui/501/" + task.name);
    if (call[0] === "print") {
      reads++;
      return loaded ? { status: 0, stdout: `program = ${args[0]}\nstate = running\npid = ${pid}\narguments = {\n${args.join("\n")}\n}\n` } : { status: 113 };
    }
    assert.equal(call[0], "bootout");
    assert.equal(held, false);
    assert.equal(existsSync(file), false, "launchd can terminate the helper when it unregisters");
    loaded = false;
    stops++;
    return { status: 0 };
  } });
  const options = { identity: plan.identity, home, platform: "darwin", entry: actor.entry, macHash: task.definition_hash, adapter,
    readTransaction: () => null, withLock: async (_settings, fn) => {
      held = true;
      try { return await fn({ assertOwned() {} }); } finally { held = false; }
    } };
  await runSavedUpdateRecovery(manifestPath, options);
  assert.ok(reads > 0);
  assert.equal(stops, 0);
  assert.ok(existsSync(file));
  pid = process.pid;
  await runSavedUpdateRecovery(manifestPath, { ...options, macHash: "different" });
  assert.equal(stops, 0);
  assert.ok(existsSync(file));
  await runSavedUpdateRecovery(manifestPath, options);
  assert.equal(stops, 1);
  assert.equal(existsSync(file), false);
});

test("a saved recovery that wakes after another version took over cannot dispatch that update", async t => {
  const { manifestPath, actor, plan } = fixture(t, "darwin");
  let reads = 0, writes = 0, waits = 0, now = 0;
  const result = await runPendingUpdateRecovery(manifestPath, {
    identity: plan.identity, platform: "darwin", entry: actor.entry, triesAgain: true,
    readTransaction: () => { reads++; return { snapshot: {}, recovery: { entry: waits ? "replacement" : actor.entry } }; },
    withLock: async (_settings, fn) => { if (!waits) throw busy(); return fn({ assertOwned() {} }); },
    retryNow: () => now,
    retrySleep: async ms => { assert.equal(ms, 10 * MINUTE); waits++; now += 24 * 60 * MINUTE; },
    brainModule: { cmdUpdate: async () => { writes++; } },
  });
  assert.equal(reads, 3);
  assert.equal(waits, 1);
  assert.equal(result.recovered, false);
  assert.equal(writes, 0);
});

// The registered job, started only by its own triggers, with a made-up update command.
function savedJob(t, platform, update) {
  t.mock.method(console, "error", () => {});
  const { manifestPath, plan, lifecycle, actor, task, scheduler } = fixture(t, platform);
  const { adapter } = scheduler;
  const job = { clock: Date.parse("2026-12-25T16:00:00Z"), tries: [], removed: 0, actor, plan, lifecycle, manifestPath, scheduler,
    pending: () => readDailyRefreshUpdateTransaction(plan.identity, lifecycle), registered: () => adapter.read(task.identity)?.enabled === true };
  adapter.remove = id => { job.removed++; Object.assign(adapter.read(id), { exists: false, owned: false, enabled: false }); };
  writeDailyRefreshUpdateTransaction({ plan, snapshot: { identity: plan.identity }, phase: "paused",
    remoteMutationMayHaveStarted: true, recovery: actor }, lifecycle);
  job.settings = { ...lifecycle, identity: plan.identity, platform, adapter, waitMs: 0, lifecycleLockOptions: lifecycle,
    entry: actor.entry, triesAgain: true, retryNow: () => job.clock, retrySleep: async ms => { job.clock += ms; },
    ...(platform === "win32" && { task: { hash: task.definition_hash, native: task.native_definition_hash } }),
    brainModule: { cmdUpdate: async () => {
      job.tries.push(job.clock);
      await update(job);
      clearDailyRefreshUpdateTransaction(plan.identity, lifecycle);
    } } };
  job.start = async () => job.registered() ? runSavedUpdateRecovery(manifestPath, job.settings) : "no job left";
  // Task Scheduler starts the job every ten minutes and skips a start while it runs.
  job.watch = async minutes => {
    const end = job.clock + minutes * MINUTE;
    while (job.clock < end && job.registered()) {
      const began = job.clock;
      await job.start();
      job.clock = Math.max(began + 10 * MINUTE, job.clock);
    }
  };
  return job;
}
const offline = () => { throw Object.assign(new Error("no answer"), { code: "NETWORK_UNREACHABLE", retryable: true }); };

for (const platform of ["win32", "darwin"]) test(platform + ": an update that met no internet finishes by itself at a later start", async t => {
  let online = false;
  const job = savedJob(t, platform, () => { if (!online) offline(); });
  assert.equal(await job.start(), 1);
  assert.equal(job.tries.length, 4);
  assert.equal(job.registered(), true, "the job stays while the update is unfinished");
  online = true;
  job.clock += 24 * 60 * MINUTE;
  assert.equal(await job.start(), 0);
  assert.equal(job.tries.length, 5);
  assert.equal(job.pending(), null);
  assert.equal(job.removed, platform === "win32" ? 1 : 0, "the Windows job leaves only after the update is finished");
});

test("a second round falls inside the hour the owner is told to wait", async t => {
  for (const [update, inOneRound] of [[offline, 4], [() => { throw new Error("refused"); }, 1]]) {
    const job = savedJob(t, "win32", update);
    const began = job.clock;
    await job.watch(60);
    assert.ok(job.tries.length > inOneRound, "a second round began");
    assert.ok(job.tries[inOneRound] - began < 60 * MINUTE);
  }
});

test("a day without internet costs a few rounds, and the update ends within about an hour after it", async t => {
  let online = false;
  const job = savedJob(t, "win32", () => { if (!online) offline(); });
  await job.watch(24 * 60);
  assert.ok(job.tries.length <= 4 * 22, String(job.tries.length));
  const back = job.clock;
  online = true;
  await job.watch(24 * 60);
  assert.equal(job.pending(), null);
  assert.ok(job.tries.at(-1) - back <= 70 * MINUTE);
  assert.equal(job.registered(), false);
});

test("an update that is refused every time rests up to three hours and never stops for good", async t => {
  const job = savedJob(t, "win32", () => { throw new Error("refused"); });
  await job.watch(48 * 60);
  const gaps = job.tries.slice(1).map((at, index) => (at - job.tries[index]) / MINUTE);
  assert.deepEqual(gaps.slice(0, 6), [20, 40, 80, 160, 180, 180]);
  assert.ok(gaps.every(gap => gap <= 180));
  assert.equal(job.registered(), true);
});

test("a clock set back, a damaged note or an update finished by a person never holds the job", async t => {
  const job = savedJob(t, "win32", () => { throw new Error("refused"); });
  await job.start();
  job.clock -= 365 * 24 * 60 * MINUTE;
  await job.start();
  assert.equal(job.tries.length, 2, "a rest that lies in the future is no rest");
  await job.start();
  assert.equal(job.tries.length, 2, "the new rest counts from the clock as it is now");
  writeFileSync(join(job.actor.entry, "../stopped.txt"), "damaged");
  await job.start();
  assert.equal(job.tries.length, 3);
  clearDailyRefreshUpdateTransaction(job.plan.identity, job.lifecycle);
  assert.equal(await job.start(), 0);
  assert.equal(job.tries.length, 3);
  assert.equal(job.registered(), false);
});

test("a resting job leaves the lease to the person who starts the update", async t => {
  const job = savedJob(t, "win32", () => { throw new Error("refused"); });
  await job.start();
  await withBrainLifecycleLockWait({ ...job.lifecycle, operation: "update", waitMs: 0 }, async lease => {
    job.clock += 24 * 60 * MINUTE;
    assert.equal(await job.start(), 0, "busy, so it waits for the next trigger");
    lease.assertOwned();
    assert.equal(job.tries.length, 1);
  });
  await job.start();
  assert.equal(job.tries.length, 2);
});

for (const platform of ["win32", "darwin"]) test(platform + ": a person's new try ends the rest, and the helper finishes that try after its window closes", async t => {
  let refused = true;
  const job = savedJob(t, platform, () => { if (refused) throw new Error("refused"); });
  for (let round = 0; round < 6; round++) { await job.start(); job.clock += 4 * 60 * MINUTE; }
  await job.start();
  const tries = job.tries.length;
  assert.equal(await job.start(), 1);
  assert.equal(job.tries.length, tries, "the helper rests");
  let starts = 0;
  job.scheduler.adapter.start = () => { starts++; };
  const saved = job.pending().recovery;
  const options = { ...job.lifecycle, ...job.scheduler, platform };
  assert.equal(renewPendingUpdateRecovery(job.plan, saved, options), saved);
  assert.equal(starts, platform === "darwin" ? 1 : 0, "the Mac job has no ten-minute trigger of its own");
  refused = false;
  assert.equal(await job.start(), 0);
  assert.equal(job.tries.length, tries + 1);
  assert.equal(job.pending(), null);
});

test("a private package keeps the helper its parent restores the files through", t => {
  const job = savedJob(t, "win32", () => {});
  const saved = job.pending().recovery;
  job.scheduler.adapter.read(updateRecoveryIdentity(job.plan.identity)).enabled = false;
  const options = { ...job.lifecycle, ...job.scheduler, platform: "win32" };
  assert.equal(renewPendingUpdateRecovery(job.plan, saved, { ...options, keep: true }), saved);
  const fresh = renewPendingUpdateRecovery(job.plan, { ...saved, kind: "private-package", swap_journal: "/made-up/swap.json" }, options);
  assert.notEqual(fresh.entry, saved.entry);
  assert.deepEqual([fresh.kind, fresh.swap_journal], ["private-package", "/made-up/swap.json"]);
});

// The Mac can keep the file of a job, switched on, while the job itself is not loaded, or an older one is.
for (const [state, change] of [
  ["is not loaded", mac => { mac.live = null; }],
  ["is loaded from an older file", mac => { mac.live = mac.live.replace(/code-[A-Za-z0-9]{6}/gu, "code-older1"); }],
]) test("a Mac helper that " + state + " is not called live, and a person's new try loads a new one", t => {
  const { home, plan, lifecycle, scheduler } = fixture(t, "darwin");
  mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true });
  const mac = { live: null, starts: 0 };
  const spawn = (_command, [verb, , source]) => {
    if (verb === "print" && mac.live === null) return { status: 113, stdout: "", stderr: "" };
    if (verb === "print") {
      const words = [...mac.live.match(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/u)[1].matchAll(/<string>(.*?)<\/string>/gu)].map(([, word]) => word);
      return { status: 0, stdout: `x = {\n\tstate = not running\n\tprogram = ${words[0]}\n\targuments = {\n${words.map(word => `\t\t${word}`).join("\n")}\n\t}\n}\n` };
    }
    if (verb === "bootout") mac.live = null;
    if (verb === "bootstrap") mac.live = readFileSync(source, "utf8");
    if (verb === "kickstart") mac.starts++;
    return { status: 0, stdout: "" };
  };
  const options = { ...lifecycle, ...scheduler, platform: "darwin",
    adapter: createNativeDailyRefreshAdapter({ platform: "darwin", home, uid: process.getuid?.() ?? 501, spawn }) };
  const saved = preparePendingUpdateRecovery(plan, options);
  assert.equal(wakePendingUpdateRecovery(plan, saved, options), true);
  assert.equal(renewPendingUpdateRecovery(plan, saved, options), saved);
  assert.equal(mac.starts, 1);
  change(mac);
  assert.equal(wakePendingUpdateRecovery(plan, saved, options), false);
  const fresh = renewPendingUpdateRecovery(plan, saved, options);
  assert.notEqual(fresh.entry, saved.entry);
  assert.ok(mac.live.includes(fresh.entry));
  assert.equal(wakePendingUpdateRecovery(plan, fresh, options), true);
});
