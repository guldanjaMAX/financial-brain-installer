import assert from "node:assert/strict";
import { isolatedLifecycleOptions } from "./fixtures/isolated-update-schedulers.mjs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync as makeTempDirectory,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  linkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

// Owner lines show the plan's own time of day.
const ownerTime = (value, timeZone) => new Date(value).toLocaleString("en-US",
  { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone }).replace(/\s+/gu, " ");

import { buildDailyRefreshDefinition } from "../operations/daily-refresh-scheduler.mjs";
import { runDailyRefresh, runDailyRefreshCli } from "../operations/daily-refresh-run.mjs";
import { acquireBrainLifecycleLock } from "../operations/brain-lifecycle-lock.mjs";
import { DriveRemovalReviewRequired } from "../operations/drive-removal-plan.mjs";
import { appendDailyObservation, appendDailySourceFailure, dailyLogPaths, dailyObservationStatus, dailyRefreshTurnStore } from "../operations/daily-refresh-observation.mjs";
import { planDailyRefresh } from "../operations/daily-refresh-plan.mjs";
import { cliTestEnvironment } from "./helpers/cli-test-environment.mjs";

const mkdtempSync = (...args) => realpathSync.native(makeTempDirectory(...args));

const plan = Object.freeze({
  ready: true,
  enabled: true,
  identity: { id: "v1-0123456789abcdef" },
  manifest_path: "/fixtures/brain.manifest.json",
  manifest_content_hash: "sha256:content",
  source_plan_hash: "sha256:sources",
  max_runtime_minutes: 45,
  sources: [
    { key: "drive", class: "machine-pull", owner: "daily-task", status: "ready", run_key: "google_drive" },
    { key: "folder", class: "machine-pull", owner: "existing-local-scheduler", status: "ready", run_key: "local_folder" },
    { key: "server", class: "server-managed", owner: "worker-cron", status: "skipped", run_key: null },
  ],
});

// Adapted from the reached P6 probe: actual planner/runner, synthetic receipts,
// deterministic budget, and explicit lifecycle/state adapters. No CLI or IO.
async function turnHarness({ platform = "darwin", heavy = "gmail", catchup = false, slow = true, backlog = true,
  keys = [heavy, "calendar", "microsoft", "upload"], base = Date.parse("2026-11-01T10:00:00.000Z") } = {}) {
  const names = key => key === "google_drive" ? ["drive"] : key === "microsoft"
    ? ["outlook_mail", "outlook_calendar", "onedrive"] : [key];
  const manifest = {
    brain: { domain: "fixture.invalid" },
    corpora: Object.fromEntries(keys.map(key => [key, { enabled: true }])),
    operations: { daily_refresh: { enabled: true, timezone: "UTC",
      sources: Object.fromEntries(keys.map(key => [key, { state: "selected" }])) } },
  };
  let plans = 0;
  const currentPlan = await planDailyRefresh({ m: manifest, manifestPath: "/fixtures/brain.json",
    platform, principal: platform === "win32" ? "sid:S-1-0-0" : "uid:501", localTimezone: "UTC",
    planLoadFn: async () => { plans++; return keys.map(key => ({ key, status: "ready",
      legs: names(key).map(source => ({ source })) })); } });
  assert.equal(currentPlan.ready, true);
  let clock = base, tick = 0, state = null, attempt = null, owned = false;
  const calls = [], receipts = [], inventory = {}, counts = { plans, locks: 0, releases: 0, reads: 0, writes: 0, banks: 0 };
  const assertOwned = () => assert.equal(owned, true, "all turn state and provider work stays under the lease");
  const store = {
    read() { assertOwned(); counts.reads++; return structuredClone(state); },
    write(value) { assertOwned(); counts.writes++; state = structuredClone(value); },
  };
  const options = {
    plan: currentPlan, platform, now: () => new Date(clock), lockNow: () => 0,
    acquireLock() { counts.locks++; assert.equal(owned, false); owned = true;
      return { assertOwned, release() { assertOwned(); counts.releases++; owned = false; } }; },
    turnStore: store,
    runSource: async source => {
      assertOwned(); calls.push(source.key); clock += slow ? 45 * 60_000 : 1;
      const more = backlog && source.key === heavy && (slow || calls.filter(key => key === heavy).length % 2 === 1);
      for (const name of source.source_names) inventory[name] = { kind: name, status: "ready", state: "ok",
        last_successful_run_at: more ? null : new Date(clock).toISOString(), latest_run: { outcome: more ? "partial" : "completed", walk_complete: !more,
          started_at: new Date(clock).toISOString(), finished_at: new Date(clock).toISOString(),
          docs_added: 1, docs_refused: 0, docs_failed: 0 } };
      return { status: more ? "partial" : "complete", ...(source.key === heavy ? { more_history: more } : {}) };
    },
    readFreshness: async () => structuredClone(inventory), writeReceipt: receipt => receipts.push(receipt),
    ...(catchup ? { scheduledCatchup: { definitionHash: `sha256:${"a".repeat(64)}`,
      attemptStore: { read: () => attempt, write: value => { assertOwned(); attempt = value; } } } } : {}),
  };
  return { plan: currentPlan, keys, calls, receipts, counts, store, options,
    advance(milliseconds) { clock += milliseconds; },
    get state() { return state; }, set state(value) { state = value; },
    async run(overrides = {}) {
      clock = base + tick++ * (catchup ? 2 * 60 * 60_000 : 24 * 60 * 60_000);
      return runDailyRefresh({ ...options, ...overrides });
    } };
}

for (const platform of ["darwin", "win32"]) {
  for (const heavy of ["gmail", "google_drive"]) {
    for (const catchup of [false, true]) {
      test(`fair turns ${platform} ${heavy} ${catchup ? "catch-up" : "ordinary"}: deferred sources progress within four eligible runs`, async () => {
        const h = await turnHarness({ platform, heavy, catchup });
        const first = await h.run();
        assert.deepEqual(h.calls, [heavy], "the first call actually consumed the budget");
        assert.equal(first.sources.filter(row => row.reason_code === "daily_runtime_budget").length, 3);
        assert.equal(first.sources[0].more_history, true);
        assert.equal(first.sources[0].freshness_advanced, false, "partial provider history stays incomplete");
        assert.equal(first.sources[0].status, "deferred");
        const second = await h.run();
        assert.equal(h.counts.locks, 2);
        assert.equal(h.counts.releases, 2);
        assert.ok(h.calls.includes("calendar"), "P6: later selected source must start within two eligible runs");
        assert.equal(second.sources.filter(row => row.reason_code === "daily_runtime_budget").length, 3);
        await h.run(); await h.run();
        assert.deepEqual(h.calls, h.keys, "every selected source gets a turn within N=4 eligible runs");
        assert.equal(h.counts.locks, 4); assert.equal(h.counts.releases, 4);
        assert.equal(h.counts.reads, 4); assert.equal(h.counts.writes, 4);
      });
    }
    test(`fair turns ${platform} ${heavy}: fast continuation control checks every selected source`, async () => {
      const h = await turnHarness({ platform, heavy, slow: false });
      const result = await h.run();
      assert.deepEqual(h.calls, [heavy, ...h.keys]);
      assert.ok(result.sources.every(row => row.status === "complete"));
      assert.equal(result.sources.some(row => row.reason_code === "daily_runtime_budget"), false);
      assert.equal(h.counts.locks, 1); assert.equal(h.counts.releases, 1);
    });
  }
}

test("fair turns reject corrupt, stale, future, wrong-plan and foreign-source ordering with a valid peer", async () => {
  for (const corrupt of [
    value => ({ ...value, schema_version: 2 }),
    value => ({ ...value, identity: "v1-other" }),
    value => ({ ...value, plan_hash: `sha256:${"f".repeat(64)}` }),
    value => ({ ...value, updated_at: "2026-10-01T00:00:00.000Z" }),
    value => ({ ...value, updated_at: "2027-01-01T00:00:00.000Z" }),
    value => ({ ...value, order: [value.order[0], value.order[0], ...value.order.slice(2)] }),
    value => ({ ...value, order: [`sha256:${"f".repeat(64)}`, ...value.order.slice(1)] }),
    value => ({ ...value, order: null }),
  ]) {
    const h = await turnHarness();
    await h.run();
    assert.ok(h.state, "the first source reached durable turn reservation");
    h.state = corrupt(h.state);
    await h.run();
    assert.deepEqual(h.calls, ["gmail", "gmail"], "rejected metadata restarts from the approved plan only");
    assert.equal(h.counts.reads, 2); assert.equal(h.counts.writes, 2);
    assert.equal(h.counts.releases, 2);
  }
  const peer = await turnHarness(); await peer.run(); await peer.run();
  assert.deepEqual(peer.calls, ["gmail", "calendar"], "valid metadata changes the decision");
});

test("fair turns bind the post-lease plan and never call a newly held, removed or independently owned source", async () => {
  const h = await turnHarness(); await h.run();
  const changed = { ...h.plan, sources: [
    h.plan.sources[0],
    { ...h.plan.sources[1], class: "held", hold_reason: "review pending" },
    { ...h.plan.sources[2], owner: "existing-local-scheduler" },
    { ...h.plan.sources[3], key: "local_folder", run_key: "local_folder", source_names: ["documents"] },
  ] };
  let validations = 0;
  const validatePlan = () => { validations++; return changed; };
  const second = await h.run({ validatePlan });
  await h.run({ validatePlan });
  assert.equal(validations, 2, "new authority is read under both leases");
  assert.deepEqual(h.calls, ["gmail", "gmail", "local_folder"]);
  assert.equal(second.sources.filter(row => row.status === "held").length, 1);
  assert.equal(h.calls.some(key => ["calendar", "microsoft", "upload"].includes(key)), false);
  assert.equal(h.counts.releases, 3);
  const peer = await turnHarness(); await peer.run(); await peer.run();
  assert.ok(peer.calls.includes("calendar"), "an unchanged selected source gets the deferred turn");
});

test("fair turns leave ordering untouched on recovery, contention, cooldown and covered-slot deferrals", async () => {
  const h = await turnHarness(); await h.run();
  const saved = structuredClone(h.state);
  let fences = 0, acquisitions = 0;
  const fenced = await h.run({ recoveryRequired: () => { fences++; return true; } });
  assert.equal(fenced.reason_code, "update_recovery_required");
  const busy = await h.run({ platform: "win32", acquireLock: () => { acquisitions++;
    throw Object.assign(new Error("busy"), { code: "brain_lifecycle_busy" }); } });
  assert.equal(busy.reason_code, "brain_lifecycle_busy");
  assert.equal(fences, 1); assert.equal(acquisitions, 1);
  assert.deepEqual(h.state, saved); assert.deepEqual(h.calls, ["gmail"]);
  assert.equal(h.counts.reads, 1); assert.equal(h.counts.writes, 1);
  await h.run(); assert.deepEqual(h.calls, ["gmail", "calendar"]);

  const retry = await turnHarness({ catchup: true });
  // Reach an incomplete attempt without consuming the runtime clock.
  let starts = 0;
  await retry.run({ runSource: () => { starts++; return { status: "partial", more_history: true, gmail_window_stalled: true }; } });
  const reserved = structuredClone(retry.state), writes = retry.counts.writes;
  const cooldown = await retry.run({ now: () => new Date("2026-11-01T10:01:00.000Z") });
  assert.equal(cooldown.reason_code, "daily_slot_retry_cooldown");
  assert.equal(starts, 4, "the preceding incomplete attempt reached every selected source");
  assert.equal(retry.counts.writes, writes); assert.deepEqual(retry.state, reserved);
  const eligible = await retry.run(); assert.ok(eligible.sources.length > 0);
  assert.equal(retry.counts.writes, writes + 1);

  const covered = await turnHarness({ catchup: true, slow: false }); await covered.run();
  const count = covered.calls.length, snapshot = structuredClone(covered.state);
  const checked = await covered.run();
  assert.equal(checked.reason_code, "daily_slot_already_checked");
  assert.equal(covered.calls.length, count); assert.deepEqual(covered.state, snapshot);
  assert.equal(covered.counts.locks, 2); assert.equal(covered.counts.releases, 2);
});

test("fair turns reserve before provider entry and preserve the next source after interruption", async () => {
  const h = await turnHarness(); let entries = 0;
  await assert.rejects(h.run({ runSource: () => { entries++;
    assert.ok(h.state, "turn reservation precedes the provider");
    throw new Error("synthetic interruption"); }, writeFailureLog: () => { throw new Error("synthetic stop"); } }), /synthetic stop/);
  assert.equal(entries, 1); assert.equal(h.counts.releases, 1);
  await h.run(); assert.deepEqual(h.calls, ["calendar"], "the next run starts deferred work after an interrupted first attempt");
});

test("fair turns preserve bank safety-net priority and cannot manufacture a source-start budget", async () => {
  for (const exhausted of [false, true]) {
    const h = await turnHarness(); const events = [];
    const current = { ...h.plan, sources: [...h.plan.sources, { key: "bank_feed", enabled: true, class: "server-managed" }] };
    const result = await h.run({ plan: current, runBankFeed: () => { events.push("bank"); return { complete: true }; },
      ...(exhausted ? { now: (() => { let reads = 0; return () => new Date(Date.parse("2026-11-01T10:00:00.000Z") +
        (reads++ > 0 ? 45 * 60_000 : 0)); })() } : {}),
      runSource: source => { events.push(source.key); return { status: "partial", more_history: true, gmail_window_stalled: true }; } });
    assert.equal(events[0], "bank"); assert.equal(result.sources[0].source, "bank_activity");
    assert.equal(h.counts.releases, 1);
    if (exhausted) { assert.deepEqual(events, ["bank"]); assert.equal(h.counts.writes, 0);
      assert.equal(result.sources.filter(row => row.reason_code === "daily_runtime_budget").length, 4); }
    else assert.ok(events.includes("calendar"));
  }
});

for (const platform of ["darwin", "win32"]) {
  test(`fair turns ${platform}: new CLI instances reload private ordering and retain failed-write custody`, async t => {
    const h = await turnHarness({ platform });
    const home = mkdtempSync(join(tmpdir(), "daily-turn-restart-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const path = join(home, "brain.json");
    // The existing file backend resolves this adjacent fixture path. There is
    // no invented manifest credential field and no key value in configuration.
    writeFileSync(path, "{}\n");
    writeFileSync(join(home, ".brain-admin-key"), createHash("sha256").update("synthetic fixture").digest("hex"), { mode: 0o600 });
    const settings = { home, platform, username: "fixture", environment: { SystemRoot: "C:/Windows" },
      runAcl: () => ({ status: 0 }) };
    const cliPlan = { ...h.plan, manifest_path: path };
    let acquired = 0, released = 0;
    const acquireLock = options => {
      const actual = acquireBrainLifecycleLock({ ...options, ...isolatedLifecycleOptions(home), platform: process.platform });
      acquired++;
      const injected = h.options.acquireLock();
      return { assertOwned() { actual.assertOwned(); injected.assertOwned(); },
        release() { actual.release(); released++; injected.release(); } };
    };
    const run = (overrides = {}) => runDailyRefreshCli(path, { ...h.options, turnStore: undefined, ...settings, acquireLock,
      buildPlan: () => cliPlan, brainModule: {}, silent: true, writeFailureLog: () => {}, readUpdateTransaction: () => null,
      ...overrides });
    await run();
    const file = join(dailyLogPaths(h.plan.identity, settings).directory, "turns.json");
    const original = readFileSync(file, "utf8");
    const state = JSON.parse(original);
    assert.equal(state.order.length, 4); assert.ok(state.order.every(key => /^sha256:[a-f0-9]{64}$/u.test(key)));
    let renames = 0;
    const failed = dailyRefreshTurnStore(h.plan.identity, { ...settings, rename: () => { renames++;
      throw Object.assign(new Error("synthetic state write failure"), { code: "EIO" }); } });
    await assert.rejects(run({ turnStore: failed }), /synthetic state write failure/);
    assert.equal(renames, 1, "the atomic replacement decision was reached");
    assert.equal(readFileSync(file, "utf8"), original); assert.deepEqual(h.calls, ["gmail"]);
    assert.equal(readdirSync(dailyLogPaths(h.plan.identity, settings).directory).some(name => name.endsWith(".tmp")), false);
    await run();
    assert.deepEqual(h.calls, ["gmail", "calendar"], "a newly constructed default CLI store reloads the deferred turn");
    assert.equal(h.counts.locks, 3); assert.equal(h.counts.releases, 3);
    assert.equal(acquired, 3); assert.equal(released, 3, "real isolated lifecycle leases were acquired and released");
    if (process.platform !== "win32") assert.equal(lstatSync(file).mode & 0o777, 0o600);
    assert.equal(lstatSync(file).nlink, 1);
    const planFile = join(home, "plan.json");
    writeFileSync(planFile, JSON.stringify(cliPlan));
    const runner = new URL("../operations/daily-refresh-run.mjs", import.meta.url).href;
    const locks = new URL("../operations/brain-lifecycle-lock.mjs", import.meta.url).href;
    const isolation = new URL("./fixtures/isolated-update-schedulers.mjs", import.meta.url).href;
    const program = `
      import { readFileSync } from 'node:fs';
      import { runDailyRefreshCli } from ${JSON.stringify(runner)};
      import { acquireBrainLifecycleLock } from ${JSON.stringify(locks)};
      import { isolatedLifecycleOptions } from ${JSON.stringify(isolation)};
      const [home, path, planFile, platform] = process.argv.slice(1);
      const plan = JSON.parse(readFileSync(planFile));
      let clock = Date.parse('2026-11-02T10:00:00.000Z'), acquired = 0, released = 0;
      const calls = [];
      await runDailyRefreshCli(path, { home, platform, username: 'fixture', silent: true,
        environment: { SystemRoot: 'C:/Windows' }, runAcl: () => ({ status: 0 }),
        buildPlan: () => plan, brainModule: {}, readUpdateTransaction: () => null,
        writeReceipt: () => {}, writeFailureLog: () => {}, readFreshness: () => ({}),
        now: () => new Date(clock),
        acquireLock(options) {
          const lease = acquireBrainLifecycleLock({ ...options, ...isolatedLifecycleOptions(home), platform: process.platform });
          acquired++;
          return { assertOwned: lease.assertOwned, release() { lease.release(); released++; } };
        },
        runSource(source) { calls.push(source.key); clock += 45 * 60_000; return { status: 'partial' }; },
      });
      console.log(JSON.stringify({ calls, acquired, released }));
    `;
    const child = spawnSync(process.execPath, ["--input-type=module", "--eval", program, home, path, planFile, platform], {
      encoding: "utf8", timeout: 30_000, env: cliTestEnvironment(home),
    });
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(JSON.parse(child.stdout), { calls: ["microsoft"], acquired: 1, released: 1 },
      "a separate process resumes the next exact source with a real isolated lease");
  });
}

test("fair turn storage rejects malformed bytes, oversized files and linked state with a normal peer", async t => {
  const h = await turnHarness(); await h.run();
  const home = mkdtempSync(join(tmpdir(), "daily-turn-storage-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const store = dailyRefreshTurnStore(h.plan.identity, { home, platform: "darwin" });
  store.write(h.state); assert.deepEqual(store.read(), h.state);
  const file = join(dailyLogPaths(h.plan.identity, { home }).directory, "turns.json");
  for (const bytes of ["{", " ".repeat(16 * 1024 + 1), JSON.stringify({ ...h.state, extra: true })]) {
    writeFileSync(file, bytes); assert.equal(store.read(), null);
  }
  store.write(h.state); const backup = join(home, "saved.json");
  writeFileSync(backup, readFileSync(file)); rmSync(file);
  linkSync(backup, file); assert.equal(store.read(), null);
  assert.throws(() => store.write(h.state), /regular unlinked/); rmSync(file);
  if (process.platform !== "win32") {
    symlinkSync(backup, file); assert.equal(store.read(), null);
    assert.throws(() => store.write(h.state), /owned safely/); rmSync(file);
  }
  store.write(h.state); assert.deepEqual(store.read(), h.state);
});

test("fair turn storage rechecks lease ownership before publication with a successful peer", async t => {
  const h = await turnHarness(); await h.run();
  const home = mkdtempSync(join(tmpdir(), "daily-turn-lease-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const store = dailyRefreshTurnStore(h.plan.identity, { home, platform: "darwin" });
  store.write(h.state);
  const file = join(dailyLogPaths(h.plan.identity, { home }).directory, "turns.json");
  const bytes = readFileSync(file, "utf8");
  const next = { ...h.state, order: [...h.state.order.slice(1), h.state.order[0]] };
  let checks = 0;
  assert.throws(() => store.write(next, { assertOwned() { checks++;
    if (checks === 2) throw new Error("synthetic lease lost"); } }), /synthetic lease lost/);
  assert.equal(checks, 2, "the staged write reached its publication ownership decision");
  assert.equal(readFileSync(file, "utf8"), bytes);
  assert.equal(readdirSync(dailyLogPaths(h.plan.identity, { home }).directory).some(name => name.endsWith(".tmp")), false);
  let peerChecks = 0;
  store.write(next, { assertOwned() { peerChecks++; } });
  assert.equal(peerChecks, 2); assert.deepEqual(store.read(), next);
});

test("fair turns keep normal selected order on repeated zero-backlog runs", async () => {
  const h = await turnHarness({ slow: false, backlog: false });
  for (let tick = 0; tick < 2; tick++) {
    const result = await h.run();
    assert.equal(result.status, "complete");
    assert.ok(result.sources.every(row => row.check_verified));
  }
  assert.deepEqual(h.calls, [...h.keys, ...h.keys]);
  assert.equal(h.counts.writes, 8); assert.equal(h.counts.locks, 2); assert.equal(h.counts.releases, 2);
});

test("daily refresh runs ready owned legs sequentially and requires freshness to advance", async () => {
  const events = [];
  const receipts = [];
  let freshnessReads = 0;
  const result = await runDailyRefresh({
    plan,
    acquireLock: () => ({ assertOwned: () => true, release: () => events.push("release") }),
    runSource: async (source) => { events.push(`run:${source.key}`); return { status: "complete" }; },
    readFreshness: async () => {
      freshnessReads += 1;
      return { drive: { last_successful_run_at: freshnessReads === 1 ? "2026-10-06T15:00:00.000Z" : "2026-10-06T15:01:00.000Z" } };
    },
    writeReceipt: (receipt) => receipts.push(receipt),
    now: (() => {
      let n = 0;
      return () => new Date(1_700_000_000_000 + n++ * 1000);
    })(),
  });
  assert.deepEqual(events, ["run:drive", "release"], "only the daily-owned leg ran and the lock enclosed it");
  assert.equal(result.status, "complete");
  assert.equal(result.sources[0].freshness_advanced, true);
  assert.ok(receipts.some((receipt) => receipt.source === "drive"), "per-source receipt was written");
});

for (const problem of ["failed", "rate-limited", "review", "Gmail continuation", "budget"]) {
  test(`mixed daily coverage names the source needing attention (${problem})`, async (t) => {
    const { dailyObservationStatus, renderDailyObservation } = await import("../operations/daily-refresh-observation.mjs");
    const { cmdHealth, dailyFreshnessRows } = await import("../brain.mjs");
    const { dailyRefreshIdentity } = await import("../operations/daily-refresh-plan.mjs");
    const home = mkdtempSync(join(tmpdir(), "daily-mixed-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const manifestPath = join(home, "brain.manifest.json");
    const manifest = { brain: { domain: "fixture.invalid" }, operations: { daily_refresh: { enabled: true } } };
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const source = (key) => ({ ...plan.sources[0], key, source_names: [key] });
    const mixed = { ...plan, manifest_path: manifestPath, identity: dailyRefreshIdentity(manifest, "tester"),
      sources: ["calendar", "drive", "gmail"].map(source) };
    const start = Date.parse("2026-11-21T12:00:00Z");
    let clock = start;
    const calls = [];
    const inventory = () => Object.fromEntries(calls.filter(key => key !== "gmail").map(key =>
      [key, { last_successful_run_at: new Date(start).toISOString() }]));
    const options = { home, platform: "darwin", principal: "tester", now: () => new Date(clock) };
    const result = await runDailyRefreshCli(manifestPath, {
      ...options, brainModule: {}, buildPlan: async () => mixed, readUpdateTransaction: () => null, silent: true,
      acquireLock: () => ({ assertOwned() {}, release() {} }),
      readFreshness: async () => inventory(),
      runSource: async ({ key }, { deadlineAt }) => {
        assert.equal(deadlineAt, start + 45 * 60_000);
        calls.push(key);
        if (key === "drive" && problem === "budget") clock = deadlineAt + 60_000;
        if (key !== "gmail") return { status: "complete" };
        if (problem === "Gmail continuation") {
          assert.ok(calls.filter(sourceKey => sourceKey === "gmail").length <= 32,
            "Gmail continuation must stop even when the clock has not advanced");
          return { more_history: true };
        }
        if (problem === "review") throw new DriveRemovalReviewRequired("Synthetic removal review");
        throw new Error(problem === "rate-limited" ? "429" : "Synthetic failure");
      },
    });
    assert.equal(result.status, "partial");
    for (const row of result.sources.slice(0, 2)) {
      assert.equal(row.status, "complete");
      assert.equal(row.freshness_advanced, true);
      assert.equal(row.last_successful_run_at_after, new Date(start).toISOString());
    }
    assert.equal(result.sources[2].freshness_advanced, false);
    assert.equal(calls.filter(key => key === "gmail").length,
      problem === "Gmail continuation" ? 32 : problem === "budget" ? 0 : 1);
    const schedule = dailyObservationStatus(mixed, { enabled: true }, { exit_code: 0 }, true, options);
    assert.equal(schedule.last_result, "partial");
    assert.equal(schedule.last_error_line, null);
    const lines = [];
    renderDailyObservation(schedule, line => lines.push(line));
    assert.ok(schedule.source_issues.some(issue => issue.source === "gmail"), "the saved source decision remains available for diagnosis");
    const needsOwner = !["budget", "Gmail continuation"].includes(problem);
    assert.equal(lines.some(line => /Daily attention: gmail: /u.test(line)), needsOwner);
    const healthLines = [];
    await cmdHealth(manifestPath, {
      reachOnly: true, resolveKey: () => "fixture-admin-label", dailyObservationOptions: options,
      logDailyAttention: line => healthLines.push(line),
      request: async url => Response.json(new URL(url).pathname === "/health"
        ? { version: "fixture", ok: true, status: "ok", vector_drain_mode: "active",
          accepting_documents: true, vector_writer_protocol: "lease-v1" }
        : { version: "fixture", backend: "d1", vector_drain_mode: "active", rows: [] }),
    });
    assert.equal(healthLines.some(line => /Daily attention: gmail: /u.test(line)), needsOwner);
    const rows = dailyFreshnessRows(mixed, { sources: Object.entries(inventory()).map(([name, receipt]) =>
      ({ name, receipt, freshness: { state: "ok" } })) }, schedule);
    assert.equal(rows[0].current_state, "ok");
    assert.equal(rows[0].last_successful_run_at, new Date(start).toISOString());
    assert.match(rows[2].daily_attention, /gmail: /u);
  });
}

test("daily coverage stays complete for all successful sources and failed for all failed sources", async () => {
  const keys = ["calendar", "drive", "gmail"];
  for (const expected of ["complete", "failed"]) {
    const completed = [];
    const result = await runDailyRefresh({
      plan: { ...plan, sources: keys.map(key => ({ ...plan.sources[0], key })) },
      acquireLock: () => ({ assertOwned() {}, release() {} }),
      runSource: async ({ key }) => {
        completed.push(key);
        if (expected === "failed") throw new Error("Synthetic source failure");
        return { status: "complete" };
      },
      readFreshness: async () => Object.fromEntries(completed.map(key =>
        [key, { last_successful_run_at: "2026-11-21T12:00:00Z" }])),
    });
    assert.deepEqual(completed, keys);
    assert.equal(result.status, expected);
    assert.deepEqual(result.sources.map(row => row.status), keys.map(() => expected));
  }
});

test("macOS daily refresh waits for a live lifecycle holder, then acquires and runs", async () => {
  const receipts = [];
  let acquireCalls = 0;
  let sourceCalls = 0;
  let freshnessReads = 0;
  let elapsed = 0;
  const busy = Object.assign(new Error("busy"), { code: "brain_lifecycle_busy" });
  const result = await runDailyRefresh({
    plan,
    platform: "darwin",
    acquireLock: () => {
      acquireCalls += 1;
      if (elapsed < 5_000) throw busy;
      return { assertOwned() {}, release() {} };
    },
    sleep: async (milliseconds) => { elapsed += milliseconds; },
    lockNow: () => elapsed,
    runSource: async () => { sourceCalls += 1; return { status: "complete" }; },
    readFreshness: async () => ({
      drive: { last_successful_run_at: ++freshnessReads === 1
        ? "2026-10-29T12:00:00.000Z"
        : "2026-10-30T12:00:00.000Z" },
    }),
    writeReceipt: (receipt) => receipts.push(receipt),
    now: () => new Date("2026-10-30T12:00:00.000Z"),
  });
  assert.equal(acquireCalls, 4, "the lock decision was retried at 0, 2, 4, and 6 seconds");
  assert.equal(sourceCalls, 1, "the source ran only after the daily acquired the lock");
  assert.equal(freshnessReads, 2, "both source evidence decisions were reached");
  assert.equal(elapsed, 6_000);
  assert.equal(result.status, "complete");
  assert.equal(result.lock_wait_ms, 6_000);
  assert.equal(receipts.at(-1).lock_wait_ms, 6_000);
});

test("macOS daily refresh makes the final lock decision when a holder releases inside the last interval", async () => {
  const receipts = [];
  let acquireCalls = 0;
  let sourceCalls = 0;
  let freshnessReads = 0;
  let elapsed = 0;
  let holderReleased = false;
  const busy = Object.assign(new Error("busy"), { code: "brain_lifecycle_busy" });
  const result = await runDailyRefresh({
    plan,
    platform: "darwin",
    acquireLock: () => {
      acquireCalls += 1;
      if (!holderReleased) throw busy;
      return { assertOwned() {}, release() {} };
    },
    sleep: async (milliseconds) => {
      if (elapsed < 54_500 && elapsed + milliseconds >= 54_500) holderReleased = true;
      elapsed += milliseconds;
    },
    lockNow: () => elapsed,
    runSource: async () => { sourceCalls += 1; return { status: "complete" }; },
    readFreshness: async () => ({
      drive: { last_successful_run_at: ++freshnessReads === 1
        ? "2026-10-29T12:00:00.000Z"
        : "2026-10-30T12:00:00.000Z" },
    }),
    writeReceipt: (receipt) => receipts.push(receipt),
    now: () => new Date("2026-10-30T12:00:00.000Z"),
  });
  assert.equal(acquireCalls, 29, "the final acquisition decision was reached at 55 seconds");
  assert.equal(sourceCalls, 1, "the source ran after the holder released inside the final interval");
  assert.equal(freshnessReads, 2, "both source evidence decisions were reached");
  assert.equal(elapsed, 55_000);
  assert.equal(result.status, "complete");
  assert.equal(result.lock_wait_ms, 55_000);
  assert.equal(receipts.at(-1).status, "complete", "the terminal receipt is not deferred");
  assert.equal(receipts.at(-1).lock_wait_ms, 55_000);
});

test("macOS daily refresh defers after the fixed 55-second lifecycle wait", async () => {
  const receipts = [];
  let acquireCalls = 0;
  let sourceCalls = 0;
  let elapsed = 0;
  const busy = Object.assign(new Error("busy"), { code: "brain_lifecycle_busy" });
  const result = await runDailyRefresh({
    plan,
    platform: "darwin",
    acquireLock: () => { acquireCalls += 1; throw busy; },
    sleep: async (milliseconds) => { elapsed += milliseconds; },
    lockNow: () => elapsed,
    runSource: async () => { sourceCalls += 1; },
    readFreshness: async () => ({}),
    writeReceipt: (receipt) => receipts.push(receipt),
    now: () => new Date("2026-10-30T12:00:00.000Z"),
  });
  assert.equal(acquireCalls, 29, "the initial decision and the final decision at 55 seconds were reached");
  assert.equal(sourceCalls, 0, "the bounded refusal stopped before source execution");
  assert.equal(elapsed, 55_000, "the final partial interval reaches the fixed total bound");
  assert.equal(result.status, "deferred");
  assert.equal(result.lock_wait_ms, 55_000);
  assert.equal(receipts.at(-1).status, "deferred");
  assert.equal(receipts.at(-1).lock_wait_ms, result.lock_wait_ms);
});

test("macOS daily refresh acquires a free lifecycle lock immediately", async () => {
  let acquireCalls = 0;
  let sourceCalls = 0;
  let freshnessReads = 0;
  let sleepCalls = 0;
  const result = await runDailyRefresh({
    plan,
    platform: "darwin",
    acquireLock: () => { acquireCalls += 1; return { assertOwned() {}, release() {} }; },
    sleep: async () => { sleepCalls += 1; },
    lockNow: () => 0,
    runSource: async () => { sourceCalls += 1; return { status: "complete" }; },
    readFreshness: async () => ({
      drive: { last_successful_run_at: ++freshnessReads === 1
        ? "2026-10-29T12:00:00.000Z"
        : "2026-10-30T12:00:00.000Z" },
    }),
    now: () => new Date("2026-10-30T12:00:00.000Z"),
  });
  assert.equal(acquireCalls, 1, "the free-lock control reached exactly one acquisition decision");
  assert.equal(sourceCalls, 1, "the free-lock control ran its source");
  assert.equal(sleepCalls, 0);
  assert.equal(result.status, "complete");
  assert.equal(result.lock_wait_ms, 0);
});

test("Windows daily refresh keeps one immediate lifecycle-lock attempt", async () => {
  let acquireCalls = 0;
  let sleepCalls = 0;
  const busy = Object.assign(new Error("busy"), { code: "brain_lifecycle_busy" });
  const result = await runDailyRefresh({
    plan,
    platform: "win32",
    acquireLock: () => { acquireCalls += 1; throw busy; },
    sleep: async () => { sleepCalls += 1; },
    lockNow: () => 0,
    runSource: async () => assert.fail("Windows lock busy must stop before source execution"),
    readFreshness: async () => ({}),
  });
  assert.equal(acquireCalls, 1, "the Windows negative sibling reached one lock decision");
  assert.equal(sleepCalls, 0, "Windows did not enter the macOS wait path");
  assert.equal(result.status, "deferred");
  assert.equal(result.lock_wait_ms, 0);
});

test("Linux daily refresh keeps one immediate lifecycle-lock attempt", async () => {
  let acquireCalls = 0;
  let sleepCalls = 0;
  const busy = Object.assign(new Error("busy"), { code: "brain_lifecycle_busy" });
  const result = await runDailyRefresh({
    plan,
    platform: "linux",
    acquireLock: () => { acquireCalls += 1; throw busy; },
    sleep: async () => { sleepCalls += 1; },
    lockNow: () => 0,
    runSource: async () => assert.fail("Linux lock busy must stop before source execution"),
    readFreshness: async () => ({}),
  });
  assert.equal(acquireCalls, 1, "the Linux sibling reached one lock decision");
  assert.equal(sleepCalls, 0, "Linux did not enter the macOS wait path");
  assert.equal(result.status, "deferred");
  assert.equal(result.lock_wait_ms, 0);
});

test("daily refresh still reclaims a stale dead lifecycle owner under the existing rules", async () => {
  const home = mkdtempSync(join(tmpdir(), "daily-stale-owner-"));
  const manifestPath = join(home, "brain.manifest.json");
  const machineLockRoot = join(home, "lifecycle-locks");
  const observedAt = new Date("2026-10-30T12:00:00.000Z");
  writeFileSync(manifestPath, "{}\n");
  const holder = acquireBrainLifecycleLock({
    manifestPath,
    operation: "fixture-holder",
    home,
    // The real lock checks the host's permission model; only the runner simulates macOS.
    platform: process.platform,
    ...isolatedLifecycleOptions(home, { machineLockRoot }),
    now: () => observedAt,
  });
  const staleAt = new Date(observedAt.getTime() - 60_001);
  for (const path of new Set([holder.path, holder.accountPath, holder.legacyPath].filter(Boolean))) {
    const ownerPath = join(path, readdirSync(path)[0]);
    utimesSync(ownerPath, staleAt, staleAt);
  }
  let acquireCalls = 0;
  let sourceCalls = 0;
  let freshnessReads = 0;
  try {
    const result = await runDailyRefresh({
      plan: { ...plan, manifest_path: manifestPath },
      home,
      platform: "darwin",
      acquireLock: (options) => {
        acquireCalls += 1;
        return acquireBrainLifecycleLock({
          ...options,
          platform: process.platform,
          ...isolatedLifecycleOptions(home, { machineLockRoot }),
          staleMs: 60_000,
          isOwnerAlive: () => false,
          now: () => observedAt,
        });
      },
      sleep: async () => assert.fail("stale-owner reclaim must complete inside the existing acquire call"),
      lockNow: () => observedAt.getTime(),
      runSource: async () => { sourceCalls += 1; return { status: "complete" }; },
      readFreshness: async () => ({
        drive: { last_successful_run_at: ++freshnessReads === 1
          ? "2026-10-29T12:00:00.000Z"
          : "2026-10-30T12:00:00.000Z" },
      }),
      now: () => observedAt,
    });
    assert.equal(acquireCalls, 1, "the daily reached the real lock acquisition decision once");
    assert.equal(sourceCalls, 1, "reclaim allowed the daily source to run");
    assert.equal(result.status, "complete");
    assert.equal(result.lock_wait_ms, 0);
  } finally {
    holder.release();
  }
});

test("daily owner copy keeps lock busy separate from a retryable network failure", async () => {
  const home = mkdtempSync(join(tmpdir(), "daily-owner-cause-"));
  const manifestPath = join(home, "brain.manifest.json");
  writeFileSync(manifestPath, "{}\n");
  const ownerPlan = {
    ...plan,
    manifest_path: manifestPath,
    sources: [{
      key: "drive", source_names: ["drive"], class: "machine-pull",
      owner: "daily-task", status: "ready", run_key: "google_drive",
    }],
  };
  let lockElapsed = 0;
  const common = {
    brainModule: {},
    buildPlan: async () => ownerPlan,
    readFreshness: async () => ({}),
    readUpdateTransaction: () => null,
    writeReceipt: () => {},
    home,
    platform: "darwin",
    now: () => new Date("2026-10-29T12:00:00.000Z"),
    lockNow: () => lockElapsed,
    sleep: async (milliseconds) => { lockElapsed += milliseconds; },
  };

  let lockDecisions = 0;
  const lockLines = [];
  const lockResult = await runDailyRefreshCli(manifestPath, {
    ...common,
    acquireLock: () => {
      lockDecisions++;
      throw Object.assign(new Error("fixture lock busy"), { code: "brain_lifecycle_busy" });
    },
    runSource: async () => assert.fail("lock busy must stop before source execution"),
    log: (line) => lockLines.push(String(line)),
  });

  let networkDecisions = 0;
  const networkLines = [];
  const networkResult = await runDailyRefreshCli(manifestPath, {
    ...common,
    acquireLock: () => ({ assertOwned() {}, release() {} }),
    runSource: async () => {
      networkDecisions++;
      throw Object.assign(new Error("fixture retryable network failure"), { code: "ECONNRESET" });
    },
    log: (line) => networkLines.push(String(line)),
  });

  const lockCopy = lockLines.join("\n");
  const networkCopy = networkLines.join("\n");
  assert.equal(lockDecisions, 29, "the real daily lifecycle classification reached the final bounded retry decision");
  assert.equal(networkDecisions, 1, "the real daily network classification was reached");
  assert.equal(lockResult.reason_code, "brain_lifecycle_busy");
  assert.equal(lockResult.lock_wait_ms, 55_000);
  assert.equal(networkResult.lock_wait_ms, 0);
  assert.equal(networkResult.sources[0].issue_code, "NETWORK_UNREACHABLE");
  assert.match(lockCopy, /another Brain operation is running.*retry after it finishes/iu);
  assert.doesNotMatch(lockCopy, /internet connection dropped/iu);
  assert.match(networkCopy, /network is unavailable.*retry this source/iu);
  assert.notEqual(lockCopy, networkCopy, "lock and network owner causes must not render uniformly");

  const { dailyObservationStatus, readDailyObservation } = await import("../operations/daily-refresh-observation.mjs");
  assert.equal(readDailyObservation(ownerPlan.identity, { home, platform: "darwin" }).record.result, "failed",
    "the observation reader ignored the additive daily receipt field after the later source failure");
  const status = dailyObservationStatus(ownerPlan, { enabled: false }, { known: true, exit_code: 0 }, true, {
    home,
    platform: "darwin",
  });
  assert.equal(status.last_result, "failed", "the status reader still parsed the observed daily outcome");
});

test("daily owner copy preserves each closed provider withholding cause", async () => {
  const home = mkdtempSync(join(tmpdir(), "daily-withheld-cause-"));
  const manifestPath = join(home, "brain.manifest.json");
  writeFileSync(manifestPath, "{}\n");
  const before = "2026-10-28T12:00:00.000Z";
  const observedAt = "2026-10-29T12:00:00.000Z";
  const ownerPlan = {
    ...plan,
    manifest_path: manifestPath,
    sources: [{
      key: "microsoft", source_names: ["microsoft"], class: "machine-pull",
      owner: "daily-task", status: "ready", run_key: "microsoft",
    }],
  };
  const causeArms = [
    {
      label: "calendar-only",
      reasons: { calendar_event_incomplete: 1 },
      ownerPattern: /1 item set aside \(1 incomplete calendar item queued for retry\)/iu,
    },
    {
      label: "credential-only",
      reasons: { credential_detected: 1 },
      ownerPattern: /1 item set aside \(1 item held by the credential safety check for review\)/iu,
    },
    {
      label: "mixed",
      reasons: { calendar_event_incomplete: 1, credential_detected: 2 },
      ownerPattern: /3 items set aside \(1 incomplete calendar item queued for retry; 2 items held by the credential safety check for review\)/iu,
    },
  ];
  const ownerLines = [];

  for (const arm of causeArms) {
    const docsWithheld = Object.values(arm.reasons).reduce((sum, count) => sum + count, 0);
    const latestRun = {
      outcome: "partial",
      walk_complete: true,
      provider_check_complete: true,
      metrics_version: 1,
      started_at: observedAt,
      finished_at: observedAt,
      files_seen: docsWithheld,
      docs_added: 0,
      docs_updated: 0,
      docs_unchanged: 0,
      docs_refused: docsWithheld,
      docs_failed: 0,
      docs_withheld: docsWithheld,
      withheld_reasons: arm.reasons,
    };
    let sourceDecisions = 0;
    let inventoryDecisions = 0;
    const receipts = [];
    const lines = [];
    const result = await runDailyRefreshCli(manifestPath, {
      brainModule: {},
      buildPlan: async () => ownerPlan,
      acquireLock: () => ({ assertOwned() {}, release() {} }),
      runSource: async () => { sourceDecisions++; return { status: "partial", partial: docsWithheld }; },
      readFreshness: async () => {
        inventoryDecisions++;
        return { microsoft: {
          kind: "microsoft",
          last_check_at: inventoryDecisions === 1 ? before : observedAt,
          last_successful_run_at: before,
          latest_run: inventoryDecisions === 1 ? { finished_at: before } : latestRun,
        } };
      },
      readUpdateTransaction: () => null,
      writeReceipt: (receipt) => receipts.push(receipt),
      log: (line) => lines.push(String(line)),
      home,
      platform: "darwin",
      now: () => new Date(observedAt),
    });
    const sourceReceipt = receipts.find((receipt) => receipt.kind === "daily_refresh_source");
    const ownerLine = lines.find((line) => line.startsWith("OK: "));
    assert.equal(sourceDecisions, 1, `${arm.label}: the source decision was reached`);
    assert.equal(inventoryDecisions, 2, `${arm.label}: both inventory decisions were reached`);
    assert.equal(result.status, "partial", `${arm.label}: withholding remains partial`);
    assert.equal(sourceReceipt?.docs_withheld, docsWithheld, `${arm.label}: exact count is durable`);
    assert.deepEqual(sourceReceipt?.withheld_reasons, arm.reasons, `${arm.label}: exact closed map is durable`);
    assert.match(ownerLine, arm.ownerPattern, `${arm.label}: the owner sees the cause and action`);
    assert.ok(ownerLine.endsWith(` Checked ${ownerTime(observedAt, ownerPlan.timezone)}.`), `${arm.label}: the completed check time is visible`);
    ownerLines.push(ownerLine);
  }

  let successDecisions = 0;
  let successInventoryDecisions = 0;
  const successLines = [];
  const successResult = await runDailyRefreshCli(manifestPath, {
    brainModule: {},
    buildPlan: async () => ownerPlan,
    acquireLock: () => ({ assertOwned() {}, release() {} }),
    runSource: async () => { successDecisions++; return { status: "complete" }; },
    readFreshness: async () => {
      successInventoryDecisions++;
      return { microsoft: {
        kind: "microsoft",
        last_successful_run_at: successInventoryDecisions === 1 ? before : observedAt,
        latest_run: successInventoryDecisions === 1 ? { finished_at: before } : {
          outcome: "completed",
          metrics_version: 1,
          files_seen: 1,
          docs_added: 1,
          docs_updated: 0,
          docs_unchanged: 0,
          docs_refused: 0,
          docs_failed: 0,
          docs_withheld: 0,
        },
      } };
    },
    readUpdateTransaction: () => null,
    writeReceipt: () => {},
    log: (line) => successLines.push(String(line)),
    home,
    platform: "darwin",
    now: () => new Date(observedAt),
  });
  const successOwnerLine = successLines.find((line) => line.startsWith("OK: "));
  assert.equal(successDecisions, 1, "success: the source decision was reached");
  assert.equal(successInventoryDecisions, 2, "success: both inventory decisions were reached");
  assert.equal(successResult.status, "complete", "success remains the completed green control");
  assert.equal(successOwnerLine, `OK: Microsoft 365 is up to date. Checked ${ownerTime(observedAt, ownerPlan.timezone)}.`);
  assert.equal(new Set(ownerLines).size, causeArms.length, "all withholding siblings render distinctly");
  assert.ok(ownerLines.every((line) => line !== successOwnerLine), "no withholding arm renders like success");
});

test("claimed source success without advanced freshness fails honestly", async () => {
  const receipts = [];
  let runCalls = 0;
  const result = await runDailyRefresh({
    plan,
    acquireLock: () => ({ assertOwned: () => true, release: () => {} }),
    runSource: async () => { runCalls += 1; return { status: "complete" }; },
    readFreshness: async () => ({ drive: { last_successful_run_at: "2026-10-06T15:00:00.000Z" } }),
    writeReceipt: (receipt) => receipts.push(receipt),
  });
  assert.equal(runCalls, 1, "source decision point was reached");
  assert.equal(result.status, "failed");
  assert.equal(result.sources[0].freshness_advanced, false);
  assert.match(result.sources[0].reason, /did not advance/i);
});

test("every claimed source leg must have a valid advancing freshness receipt", async () => {
  const multiLegPlan = {
    ...plan,
    sources: [{
      key: "mail-and-files",
      class: "machine-pull",
      owner: "daily-task",
      status: "ready",
      run_key: "provider",
      source_names: ["mail", "files"],
    }],
  };
  let reads = 0;
  let runs = 0;
  const missingLeg = await runDailyRefresh({
    plan: multiLegPlan,
    acquireLock: () => ({ assertOwned: () => true, release: () => {} }),
    runSource: async () => { runs += 1; return { status: "complete" }; },
    readFreshness: async () => ++reads === 1
      ? { mail: { last_successful_run_at: "2026-10-06T10:00:00.000Z" } }
      : { mail: { last_successful_run_at: "2026-10-06T11:00:00.000Z" } },
    writeReceipt: () => {},
  });
  assert.equal(runs, 1, "the multi-leg source execution decision was reached");
  assert.equal(missingLeg.status, "failed");
  assert.deepEqual(missingLeg.sources[0].missing_freshness_sources, ["files"]);

  reads = 0;
  const invalidFirstReceipt = await runDailyRefresh({
    plan: { ...multiLegPlan, sources: [{ ...multiLegPlan.sources[0], source_names: ["mail"] }] },
    acquireLock: () => ({ assertOwned: () => true, release: () => {} }),
    runSource: async () => ({ status: "complete" }),
    readFreshness: async () => ++reads === 1
      ? {}
      : { mail: { last_successful_run_at: "not-a-timestamp" } },
    writeReceipt: () => {},
  });
  assert.equal(invalidFirstReceipt.status, "failed");

  reads = 0;
  const control = await runDailyRefresh({
    plan: multiLegPlan,
    acquireLock: () => ({ assertOwned: () => true, release: () => {} }),
    runSource: async () => ({ status: "complete" }),
    readFreshness: async () => ++reads === 1
      ? {
          mail: { last_successful_run_at: "2026-10-06T10:00:00.000Z" },
          files: { last_successful_run_at: "2026-10-06T10:00:00.000Z" },
        }
      : {
          mail: { last_successful_run_at: "2026-10-06T11:00:00.000Z" },
          files: { last_successful_run_at: "2026-10-06T11:00:00.000Z" },
        },
    writeReceipt: () => {},
  });
  assert.equal(control.status, "complete", "all advancing legs remain a green control");
});

test("unavailable daily-owned work is retained as a failed source outcome", async () => {
  let runCalls = 0;
  const result = await runDailyRefresh({
    plan: {
      ...plan,
      sources: [{
        key: "configured-source", class: "machine-pull", owner: "daily-task",
        status: "unavailable", run_key: "configured-source", source_names: ["configured-source"],
      }],
    },
    acquireLock: () => ({ assertOwned: () => true, release: () => {} }),
    runSource: async () => { runCalls += 1; },
    readFreshness: async () => ({}),
    writeReceipt: () => {},
  });
  assert.equal(runCalls, 0, "unavailable work was classified before execution");
  assert.equal(result.status, "failed");
  assert.equal(result.sources.length, 1);
  assert.equal(result.sources[0].status, "unavailable");
});

test("unknown source exceptions retain only a safe diagnostic detail", async () => {
  const privateSentinel = ["SYNTHETIC", "PRIVATE", "VALUE"].join("_");
  const receipts = [];
  let runCalls = 0;
  const result = await runDailyRefresh({
    plan,
    acquireLock: () => ({ assertOwned: () => true, release: () => {} }),
    runSource: async () => { runCalls += 1; throw new Error(`fixture ${privateSentinel}`); },
    readFreshness: async () => ({}),
    writeReceipt: (receipt) => receipts.push(receipt),
  });
  assert.equal(runCalls, 1, "the exception boundary was reached");
  assert.equal(result.status, "failed");
  assert.equal(result.sources[0].reason_code, "source_execution_failed");
  assert.equal(result.sources[0].issue_code, "UNKNOWN");
  assert.equal(typeof result.sources[0].detail, "string");
  assert.ok(result.sources[0].detail.length > 0 && result.sources[0].detail.length <= 200);
  assert.doesNotMatch(JSON.stringify(receipts), new RegExp(privateSentinel));
});

test("removal review failures retain safe cause, attention, status, and daily-log evidence", async () => {
  const home = mkdtempSync(join(tmpdir(), "daily-removal-review-"));
  const manifestPath = join(home, "brain.manifest.json");
  writeFileSync(manifestPath, "{}\n");
  const fingerprint = "a".repeat(64);
  const reviewPlan = {
    ...plan,
    manifest_path: manifestPath,
    sources: [{
      key: "archive", class: "machine-pull", owner: "daily-task", status: "ready",
      run_key: "archive", source_names: ["archive"],
    }],
  };
  let sourceCalls = 0;
  const error = new DriveRemovalReviewRequired(
    `2 stored document(s) would be removed across 0 source removal(s) and 9 replacement family review(s). ` +
      `Source cleanup would remove 0 of 861 stored documents (0.0%). --apply-removals ${fingerprint}`,
  );
  error.removal_review = Object.freeze({
    stored_documents_to_remove: 2,
    source_removals: 0,
    replacement_family_reviews: 9,
    source_cleanup_percentage: 0,
    fingerprint,
  });
  const now = () => new Date("2026-10-21T16:00:00.000Z");
  const result = await runDailyRefreshCli(manifestPath, {
    brainModule: {},
    buildPlan: async () => reviewPlan,
    acquireLock: () => ({ assertOwned() {}, release() {} }),
    runSource: async () => { sourceCalls += 1; throw error; },
    readFreshness: async () => ({}),
    readUpdateTransaction: () => null,
    home,
    platform: "darwin",
    now,
    silent: true,
  });

  assert.equal(sourceCalls, 1, "the removal-review decision point was reached");
  assert.equal(result.status, "waiting_for_owner");
  assert.equal(result.sources[0].status, "waiting_for_owner");
  assert.equal(result.sources[0].issue_code, "SAFETY_REVIEW_REQUIRED");
  assert.equal(result.sources[0].reason_code, "removal_review");
  const review = result.sources[0].removal_reviews[0];
  assert.equal(review.stored_documents_to_remove, 2);
  assert.equal(review.source_removals, 0);
  assert.equal(review.replacement_family_reviews, 9);
  assert.equal(review.source_cleanup_percentage, 0);
  assert.equal(review.fingerprint, fingerprint);
  assert.ok(result.sources[0].reason.includes(review.apply_command));
  assert.equal(result.sources[0].detail, review.apply_command);
  assert.doesNotMatch(result.sources[0].detail, /[\r\n]/u);
  assert.deepEqual(result.schedule_attention, [
    "archive: waiting for owner approval of a removal review.",
  ]);
  assert.doesNotMatch(result.schedule_attention[0], /--apply-removals|then run|re-run/iu);

  const logPath = join(home, ".brain", "logs", reviewPlan.identity.id, "daily.log");
  const logRecords = readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const failures = logRecords.filter((record) => record.kind === "source_failure");
  assert.equal(failures.length, 1, "the failed source wrote exactly one diagnostic log record");
  assert.equal(failures[0].source, "archive");
  assert.equal(failures[0].issue_code, "SAFETY_REVIEW_REQUIRED");
  assert.equal(failures[0].detail, result.sources[0].detail);

  const { dailyObservationStatus, renderDailyObservation } = await import("../operations/daily-refresh-observation.mjs");
  const schedule = dailyObservationStatus(reviewPlan, {
    enabled: true, plan_matches_registered_definition: true, registered_node_usable: true,
  }, { known: true, running: false, exit_code: 0 }, true, { home, platform: "darwin", now });
  assert.deepEqual(schedule.schedule_attention, result.schedule_attention,
    "daily status reads the persisted removal-review attention");
  assert.deepEqual(schedule.source_issues, [{
    source: "archive", issue_code: "SAFETY_REVIEW_REQUIRED", detail: result.sources[0].detail,
    status: "waiting_for_owner", reason_code: "removal_review", removal_reviews: [review],
  }]);
  assert.equal(JSON.parse(JSON.stringify(schedule)).source_issues[0].issue_code, "SAFETY_REVIEW_REQUIRED",
    "daily status JSON carries the source issue code");
  const lines = [];
  renderDailyObservation(schedule, (line) => lines.push(line));
  assert.ok(lines.includes(`Daily attention: ${result.schedule_attention[0]}`));
  assert.doesNotMatch(lines.join("\n"), /SAFETY_REVIEW_REQUIRED|--apply-removals/, "operator details stay in the proven diagnostic record, not the owner line");
});

test("a private manifest path cannot hide removal evidence or later completed daily runs", async t => {
  const home = mkdtempSync(join(tmpdir(), "daily-private-path-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const manifestPath = join(home, "family-\u{1f469}\u200d\u{1f467}.json");
  writeFileSync(manifestPath, "{}\n");
  const reviewPlan = { ...plan, manifest_path: manifestPath, sources: [plan.sources[0]] };
  const earlier = "2026-10-20T12:00:00.000Z";
  const later = "2026-10-21T12:00:00.000Z";
  const settings = { home, platform: "darwin", now: () => new Date(later) };
  const review = { source: "drive", kind: "drive", stored_documents_to_remove: 2,
    source_removals: 2, replacement_family_reviews: 0, fingerprint: "a".repeat(64),
    approval_fingerprint: "b".repeat(64) };
  const observation = () => dailyObservationStatus(reviewPlan, { enabled: false },
    { known: true, running: false, exit_code: 0 }, true, settings);
  // Earlier releases recorded the aggregate facts without embedding the manifest.
  appendDailyObservation(plan.identity, { started_at: earlier, completed_at: null,
    result: "running", error: null }, settings);
  appendDailySourceFailure(plan.identity, { observed_at: earlier, source: "drive",
    issue_code: "SAFETY_REVIEW_REQUIRED", detail: "Two removals require review.",
    removal_reviews: [review] }, settings);
  appendDailyObservation(plan.identity, { started_at: earlier, completed_at: earlier,
    result: "waiting_for_owner", error: "A source is waiting for owner approval of removals." }, settings);
  assert.equal(observation().source_issues?.[0].removal_reviews[0].fingerprint, review.fingerprint);
  appendDailyObservation(plan.identity, { started_at: later, completed_at: later,
    result: "complete", error: null }, settings);
  assert.equal(observation().last_result, "complete");

  let reached = 0;
  const held = new DriveRemovalReviewRequired("Two removals require review.");
  held.removal_review = review;
  const result = await runDailyRefreshCli(manifestPath, {
    ...settings, brainModule: {}, buildPlan: async () => reviewPlan, silent: true,
    acquireLock: () => ({ assertOwned() {}, release() {} }),
    runSource: async () => { reached++; throw held; },
    readFreshness: async () => ({}), readUpdateTransaction: () => null,
  });
  assert.equal(reached, 1);
  assert.equal(result.status, "waiting_for_owner");
  const receipt = JSON.parse(readFileSync(join(home, ".brain", "daily-receipts", plan.identity.id + ".json")));
  for (const row of [result.sources[0], receipt.sources[0], observation().source_issues[0]]) {
    const saved = row.removal_reviews[0];
    assert.equal(saved.stored_documents_to_remove, 2);
    assert.equal(saved.fingerprint, review.fingerprint);
    assert.equal(saved.approval_fingerprint, review.approval_fingerprint);
    assert.ok(saved.apply_command.includes("<manifest>"));
    assert.ok(saved.apply_command.includes("--approve-removals " + review.approval_fingerprint));
    assert.ok(!JSON.stringify(row).includes(manifestPath));
  }
  assert.match(result.sources[0].reason, /replace <manifest>/i);
});

test("unknown failures redact planted secrets and log each failed source independently", async () => {
  const home = mkdtempSync(join(tmpdir(), "daily-failure-redaction-"));
  const manifestPath = join(home, "brain.manifest.json");
  writeFileSync(manifestPath, "{}\n");
  const plantedSecret = ["sk", "abcdefghijklmnopqrstuvwxyzABCDEF"].join("-");
  const outsidePath = ["", "private", "fixture", "owner", "source.txt"].join("/");
  const failurePlan = {
    ...plan,
    manifest_path: manifestPath,
    sources: ["first", "second"].map((key) => ({
      key, class: "machine-pull", owner: "daily-task", status: "ready", run_key: key, source_names: [key],
    })),
  };
  let sourceCalls = 0;
  const result = await runDailyRefreshCli(manifestPath, {
    brainModule: {},
    buildPlan: async () => failurePlan,
    acquireLock: () => ({ assertOwned() {}, release() {} }),
    runSource: async (source) => {
      sourceCalls += 1;
      throw new Error(source.key === "first"
        ? `provider rejected ${plantedSecret} while reading ${outsidePath}`
        : "second synthetic source stopped");
    },
    readFreshness: async () => ({}),
    readUpdateTransaction: () => null,
    home,
    platform: "darwin",
    now: () => new Date("2026-10-21T17:00:00.000Z"),
    silent: true,
  });

  assert.equal(sourceCalls, 2, "both source execution decision points were reached");
  assert.equal(result.sources.length, 2);
  assert.deepEqual(result.sources.map((source) => source.issue_code), ["UNKNOWN", "UNKNOWN"]);
  assert.deepEqual(result.sources.map((source) => source.reason_code), [
    "source_execution_failed", "source_execution_failed",
  ]);
  assert.deepEqual(result.sources.map((source) => source.source), ["first", "second"]);
  const receiptText = JSON.stringify(result);
  assert.doesNotMatch(receiptText, new RegExp(plantedSecret));
  assert.doesNotMatch(receiptText, new RegExp(outsidePath));
  assert.match(result.sources[0].detail, /\[REDACTED:openai_legacy_key\]/u);
  assert.match(result.sources[0].detail, /\[REDACTED:path\]/u);
  assert.ok(result.sources.every((source) => source.detail.length <= 200 && !/[\r\n]/u.test(source.detail)));

  const logPath = join(home, ".brain", "logs", failurePlan.identity.id, "daily.log");
  const logText = readFileSync(logPath, "utf8");
  assert.doesNotMatch(logText, new RegExp(plantedSecret));
  assert.doesNotMatch(logText, new RegExp(outsidePath));
  const failures = logText.trim().split("\n").map((line) => JSON.parse(line))
    .filter((record) => record.kind === "source_failure");
  assert.equal(failures.length, 2, "each failed source wrote its own diagnostic log record");
  assert.deepEqual(failures.map((record) => record.source), ["first", "second"]);
  assert.deepEqual(failures.map((record) => record.issue_code), ["UNKNOWN", "UNKNOWN"]);
});

test("daily failure details redact canonical credential and bounded path views before persistence", async () => {
  const pathTail = "records/private-note.txt";
  const lineWrapped = `sk-${"a".repeat(16)}\n${"b".repeat(16)}`;
  const formatSplit = `sk-${"c".repeat(16)}\u200b${"d".repeat(16)}`;
  const ordinary = `sk-${"e".repeat(32)}`;
  const arms = [
    {
      label: "absolute path containing a space",
      message: `unable to read /private/fixture/client ${pathTail}`,
      check(detail) {
        assert.equal(detail.includes(pathTail), false, "the bounded path tail must not survive");
        assert.match(detail, /\[REDACTED:path\]/u);
      },
    },
    {
      label: "line-wrapped credential",
      message: `provider returned ${lineWrapped}`,
      check(detail) {
        assert.equal(detail.replace(/\s/gu, "").includes(lineWrapped.replace(/\s/gu, "")), false,
          "joining persisted whitespace must not reconstruct the credential");
      },
    },
    {
      label: "format-control-split credential",
      message: `provider returned ${formatSplit}`,
      check(detail) {
        assert.equal(detail.replace(/\u200b/gu, "").includes(formatSplit.replace(/\u200b/gu, "")), false,
          "removing persisted format controls must not reconstruct the credential");
      },
    },
    {
      label: "ordinary credential control",
      message: `provider returned ${ordinary}`,
      check(detail) {
        assert.equal(detail.includes(ordinary), false);
        assert.match(detail, /\[REDACTED:openai_legacy_key\]/u,
          "the ordinary scanner path remains the green control");
      },
    },
  ];

  let sourceCalls = 0;
  for (const arm of arms) {
    const logged = [];
    const result = await runDailyRefresh({
      plan: {
        ...plan,
        sources: [{
          key: "fixture", class: "machine-pull", owner: "daily-task", status: "ready",
          run_key: "fixture", source_names: ["fixture"],
        }],
      },
      acquireLock: () => ({ assertOwned() {}, release() {} }),
      runSource: async () => { sourceCalls += 1; throw new Error(arm.message); },
      readFreshness: async () => ({}),
      writeReceipt() {},
      writeFailureLog: (record) => logged.push(record),
      now: () => new Date("2026-10-21T18:00:00.000Z"),
    });
    assert.equal(result.status, "failed", `${arm.label}: the failure decision was reached`);
    assert.equal(logged.length, 1, `${arm.label}: exactly one persisted log detail was produced`);
    assert.equal(logged[0].detail, result.sources[0].detail,
      `${arm.label}: the receipt and journal share the sanitized detail`);
    arm.check(result.sources[0].detail);
  }
  assert.equal(sourceCalls, arms.length, "all adversarial and control source decisions were reached");
});

test("complete and partial source receipts preserve their fields and add closed progress metadata", async () => {
  const observedAt = "2026-10-21T18:00:00.000Z";
  const before = "2026-10-20T18:00:00.000Z";
  const after = "2026-10-21T18:00:00.000Z";
  const expected = (status) => {
    const source = {
      schema_version: 1,
      kind: "daily_refresh_source",
      identity: "v1-0123456789abcdef",
      source: "drive",
      status,
      started_at: observedAt,
      completed_at: observedAt,
      last_successful_run_at_before: before,
      last_successful_run_at_after: after,
      freshness_advanced: true,
      check_verified: true,
      no_change: false,
      last_check_at_before: before,
      last_check_at_after: after,
      docs_refused: null,
      docs_withheld: 0,
      docs_excluded: null,
      missing_freshness_sources: [],
      unadvanced_freshness_sources: [],
      reason: null,
      progress: { schema_version:1, checkpoint_revision:null, phase:"unknown", last_provider_check_at:Date.parse(observedAt),
        last_progress_at:null, queued_work:0, no_progress_count:0, next_retry_at:null, reason_code:"current" },
    };
    return [source, {
      schema_version: 1,
      kind: "daily_refresh",
      identity: "v1-0123456789abcdef",
      status,
      started_at: observedAt,
      completed_at: observedAt,
      lock_wait_ms: 0,
      schedule_attention: status === "partial"
        ? ["drive: finished checking with some items left to review."] : [],
      sources: [source],
    }];
  };

  for (const status of ["complete", "partial"]) {
    const receipts = [];
    let reads = 0;
    let sourceCalls = 0;
    await runDailyRefresh({
      plan,
      acquireLock: () => ({ assertOwned() {}, release() {} }),
      runSource: async () => {
        sourceCalls += 1;
        return { status: "complete", ...(status === "partial" ? { partial: 1 } : {}) };
      },
      readFreshness: async () => ({
        drive: { last_successful_run_at: reads++ === 0 ? before : after },
      }),
      writeReceipt: (receipt) => receipts.push(receipt),
      now: () => new Date(observedAt),
    });
    assert.equal(sourceCalls, 1, `${status} control reached source execution`);
    assert.equal(reads, 2, `${status} control reached both freshness decisions`);
    assert.equal(JSON.stringify(receipts), JSON.stringify(expected(status)),
      `${status} receipt bytes match the pinned progress receipt shape`);
  }
});

test("a restarted scheduled runner honors an update recovery-required receipt", async () => {
  const directory = mkdtempSync(join(tmpdir(), "daily-run-recovery-"));
  const manifestPath = join(directory, "brain.manifest.json");
  writeFileSync(manifestPath, "{}\n");
  let runs = 0;
  let transactionReads = 0;
  const receipts = [];
  const result = await runDailyRefreshCli(manifestPath, {
    home: directory,
    brainModule: {},
    buildPlan: async () => ({ ...plan, manifest_path: manifestPath }),
    readUpdateTransaction: () => {
      transactionReads += 1;
      return { phase: "recovery_required" };
    },
    acquireLock: () => ({ assertOwned: () => true, release: () => {} }),
    runSource: async () => { runs += 1; return { status: "complete" }; },
    readFreshness: async () => ({ drive: { last_successful_run_at: "2026-10-06T12:00:00.000Z" } }),
    writeReceipt: (receipt) => receipts.push(receipt),
    silent: true,
  });
  assert.equal(transactionReads, 2, "the incomplete receipt was detected before admission and rechecked under the daily lease");
  assert.equal(runs, 0);
  assert.equal(result.status, "deferred");
  assert.equal(result.reason_code, "update_recovery_required");
  assert.equal(receipts.at(-1).status, "deferred");
});

test("a recovery fence created while the runner acquires its lease still defers all sources", async () => {
  const directory = mkdtempSync(join(tmpdir(), "daily-run-recovery-race-"));
  const manifestPath = join(directory, "brain.manifest.json");
  writeFileSync(manifestPath, "{}\n");
  let recovering = false;
  let runs = 0;
  let transactionReads = 0;
  let releases = 0;
  const receipts = [];
  const result = await runDailyRefreshCli(manifestPath, {
    home: directory,
    brainModule: {},
    buildPlan: async () => ({ ...plan, manifest_path: manifestPath }),
    readUpdateTransaction: () => {
      transactionReads += 1;
      return recovering ? { phase: "recovery_required" } : null;
    },
    acquireLock: () => {
      recovering = true;
      return { assertOwned: () => true, release: () => { releases += 1; } };
    },
    runSource: async () => { runs += 1; return { status: "complete" }; },
    readFreshness: async () => ({ drive: { last_successful_run_at: "2026-10-06T12:00:00.000Z" } }),
    writeReceipt: (receipt) => receipts.push(receipt),
    silent: true,
  });
  assert.equal(transactionReads, 2, "recovery was inspected before admission and again after lease acquisition");
  assert.equal(runs, 0);
  assert.equal(releases, 1);
  assert.equal(result.status, "deferred");
  assert.equal(result.reason_code, "update_recovery_required");
  assert.equal(receipts.at(-1).status, "deferred");
});

test("the runner accepts only Node-path drift and reports that the daily schedule needs refresh", async () => {
  const directory = mkdtempSync(join(tmpdir(), "daily-run-node-drift-"));
  const manifestPath = join(directory, "brain.manifest.json");
  writeFileSync(manifestPath, "{}\n");
  const currentPlan = {
    ...plan,
    manifest_path: manifestPath,
    manifest_path_hash: "sha256:path",
    cron: "0 9 * * *",
    timezone: "UTC",
    sources: [{
      key: "drive", class: "machine-pull", owner: "daily-task", status: "ready",
      run_key: "google_drive", source_names: ["drive"],
    }],
  };
  const definitionOptions = {
    platform: "darwin",
    nodePath: "/new/runtime/node",
    brainPath: "/runtime/brain.mjs",
    runnerPath: "/runtime/daily-refresh-run.mjs",
  };
  const registered = buildDailyRefreshDefinition(currentPlan, {
    ...definitionOptions,
    nodePath: "/old/runtime/node",
  });
  let reads = 0;
  const schedulerAdapter = {
    read: () => {
      reads += 1;
      return { exists: true, owned: true, enabled: true, definition: registered };
    },
  };
  const lines = [];
  let sourceRuns = 0;
  let freshnessReads = 0;
  const runnerOptions = {
    home: directory,
    brainModule: {},
    buildPlan: async () => currentPlan,
    expectedDefinitionHash: registered.definition_hash,
    platform: "darwin",
    definitionOptions: {
      ...definitionOptions,
      nodePathExists: () => true,
      nodeRealpath: (path) => path,
      nodePathStat: () => ({ isFile: () => true }),
      nodePathAccess: () => {},
    },
    schedulerAdapter,
    acquireLock: () => ({ assertOwned: () => true, release: () => {} }),
    runSource: async () => { sourceRuns += 1; return { status: "complete" }; },
    readFreshness: async () => ({
      drive: { last_successful_run_at: ++freshnessReads === 1
        ? "2026-10-06T15:00:00.000Z"
        : "2026-10-06T15:01:00.000Z" },
    }),
    readUpdateTransaction: () => null,
    writeReceipt: () => {},
    log: (line) => lines.push(line),
    silent: false,
  };
  const result = await runDailyRefreshCli(manifestPath, runnerOptions);
  assert.ok(reads > 0, "the runner inspected the registered native definition");
  assert.equal(sourceRuns, 1, "the Node-drift control executes its one ready daily source exactly once");
  assert.equal(result.status, "complete");
  assert.equal(result.sources[0].freshness_advanced, true);
  assert.deepEqual(result.schedule_attention, ["daily schedule needs refresh (Node changed)"]);
  assert.ok(lines.includes("Needs you: Ask your installer to check the daily refresh schedule."));

  const updateSteps = [];
  const deferred = await runDailyRefreshCli(manifestPath, {
    ...runnerOptions,
    brainModule: { finishDeferredQueueUpdate: async (path, options) => {
      assert.equal(path, manifestPath);
      assert.equal(options.checkOnly, true);
      updateSteps.push("queue checked");
      return true;
    } },
    startMacDeferredUpdate: async (path) => {
      assert.equal(path, manifestPath);
      updateSteps.push("update launched outside the daily job");
    },
    runSource: async () => assert.fail("daily runner must leave the Brain to the update"),
  });
  assert.deepEqual(updateSteps, ["queue checked", "update launched outside the daily job"]);
  assert.equal(deferred.status, "deferred");
  assert.ok(lines.some(line => /saved Brain update has started/u.test(line)));

  const changedPlan = { ...currentPlan, source_plan_hash: "sha256:changed-sources" };
  let driftRuns = 0;
  await assert.rejects(() => runDailyRefreshCli(manifestPath, {
    home: directory,
    brainModule: {},
    buildPlan: async () => changedPlan,
    expectedDefinitionHash: registered.definition_hash,
    platform: "darwin",
    definitionOptions: {
      ...definitionOptions,
      nodePathExists: () => true,
      nodeRealpath: (path) => path,
      nodePathStat: () => ({ isFile: () => true }),
      nodePathAccess: () => {},
    },
    schedulerAdapter,
    runSource: async () => { driftRuns += 1; },
    readFreshness: async () => ({}),
    writeReceipt: () => {},
    silent: true,
  }), /manifest or source plan changed/i);
  assert.equal(driftRuns, 0, "source-plan drift reaches the schedule decision before source execution");
});

test("the runner names a missing registered Node binary before any source runs", async () => {
  const directory = mkdtempSync(join(tmpdir(), "daily-run-node-missing-"));
  const manifestPath = join(directory, "brain.manifest.json");
  writeFileSync(manifestPath, "{}\n");
  const currentPlan = {
    ...plan,
    manifest_path: manifestPath,
    manifest_path_hash: "sha256:path",
    cron: "0 9 * * *",
    timezone: "UTC",
    sources: [{
      key: "drive", class: "machine-pull", owner: "daily-task", status: "ready",
      run_key: "google_drive", source_names: ["drive"],
    }],
  };
  const registered = buildDailyRefreshDefinition(currentPlan, {
    platform: "darwin",
    nodePath: "/missing/runtime/node",
    brainPath: "/runtime/brain.mjs",
    runnerPath: "/runtime/daily-refresh-run.mjs",
  });
  let reads = 0;
  let runs = 0;
  await assert.rejects(() => runDailyRefreshCli(manifestPath, {
    home: directory,
    brainModule: {},
    buildPlan: async () => currentPlan,
    expectedDefinitionHash: registered.definition_hash,
    platform: "darwin",
    definitionOptions: {
      nodePath: "/current/runtime/node",
      brainPath: registered.brain_path,
      runnerPath: registered.runner_path,
      nodePathExists: () => false,
      nodePathStat: () => ({ isFile: () => true }),
      nodePathAccess: () => {},
    },
    schedulerAdapter: {
      read: () => {
        reads += 1;
        return { exists: true, owned: true, enabled: true, definition: registered };
      },
    },
    runSource: async () => { runs += 1; },
    readFreshness: async () => ({}),
    writeReceipt: () => {},
    silent: true,
  }), /registered Node binary is missing/i);
  assert.ok(reads > 0, "the missing-binary decision inspected the registered definition");
  assert.equal(runs, 0);
});

test("the runner refuses a present non-executable registered Node before any source runs", async () => {
  const directory = mkdtempSync(join(tmpdir(), "daily-run-node-unusable-"));
  const manifestPath = join(directory, "brain.manifest.json");
  writeFileSync(manifestPath, "{}\n");
  const currentPlan = {
    ...plan,
    manifest_path: manifestPath,
    manifest_path_hash: "sha256:path",
    cron: "0 9 * * *",
    timezone: "UTC",
    sources: [{
      key: "drive", class: "machine-pull", owner: "daily-task", status: "ready",
      run_key: "google_drive", source_names: ["drive"],
    }],
  };
  const registeredPath = "/registered/runtime/node";
  const currentPath = "/current/runtime/node";
  const registered = buildDailyRefreshDefinition(currentPlan, {
    platform: "darwin",
    nodePath: registeredPath,
    brainPath: "/runtime/brain.mjs",
    runnerPath: "/runtime/daily-refresh-run.mjs",
  });
  let reads = 0;
  let runs = 0;
  await assert.rejects(() => runDailyRefreshCli(manifestPath, {
    home: directory,
    brainModule: {},
    buildPlan: async () => currentPlan,
    expectedDefinitionHash: registered.definition_hash,
    platform: "darwin",
    definitionOptions: {
      nodePath: currentPath,
      brainPath: registered.brain_path,
      runnerPath: registered.runner_path,
      nodePathExists: () => true,
      nodeRealpath: (path) => path,
      nodePathStat: () => ({ isFile: () => true }),
      nodePathAccess: (path) => {
        if (path === registeredPath) throw Object.assign(new Error("not executable"), { code: "EACCES" });
      },
    },
    schedulerAdapter: {
      read: () => {
        reads += 1;
        return { exists: true, owned: true, enabled: true, definition: registered };
      },
    },
    runSource: async () => { runs += 1; },
    readFreshness: async () => ({}),
    writeReceipt: () => {},
    silent: true,
  }), /registered Node binary is not executable/i);
  assert.ok(reads > 0, "the unusable-binary decision inspected the registered definition");
  assert.equal(runs, 0, "an unusable registered launcher stops before source execution");
});

test("runtime exhaustion reaches the decision point and defers remaining sources", async () => {
  let runCalls = 0;
  const boundedPlan = {
    ...plan,
    max_runtime_minutes: 1,
    sources: [
      ...plan.sources,
      { key: "mail", class: "machine-pull", owner: "daily-task", status: "ready", run_key: "gmail" },
    ],
  };
  const times = [
    "2026-10-06T15:00:00.000Z",
    "2026-10-06T15:01:00.000Z",
    "2026-10-06T15:01:01.000Z",
    "2026-10-06T15:01:02.000Z",
  ];
  const result = await runDailyRefresh({
    plan: boundedPlan,
    acquireLock: () => ({ assertOwned: () => true, release: () => {} }),
    runSource: async () => { runCalls += 1; return { status: "complete" }; },
    readFreshness: async () => ({}),
    writeReceipt: () => {},
    now: () => new Date(times.shift() || "2026-10-06T15:01:03.000Z"),
  });
  assert.equal(runCalls, 0, "no source starts after the runner reaches its runtime decision point");
  assert.equal(result.status, "failed");
  assert.deepEqual(result.sources.map((source) => source.status), ["deferred", "deferred"]);
  assert.ok(result.sources.every((source) => /runtime budget/i.test(source.reason)));
});

test("macOS lifecycle waiting counts toward the existing daily runtime budget", async () => {
  let elapsed = 0;
  let freshnessReads = 0;
  const sourceCalls = [];
  const busy = Object.assign(new Error("busy"), { code: "brain_lifecycle_busy" });
  const baseTime = Date.parse("2026-10-30T12:00:00.000Z");
  const result = await runDailyRefresh({
    plan: {
      ...plan,
      max_runtime_minutes: 1,
      sources: [
        plan.sources[0],
        { ...plan.sources[0], key: "mail", source_names: ["mail"], run_key: "gmail" },
      ],
    },
    platform: "darwin",
    acquireLock: () => {
      if (elapsed < 54_000) throw busy;
      return { assertOwned() {}, release() {} };
    },
    sleep: async (milliseconds) => { elapsed += milliseconds; },
    lockNow: () => elapsed,
    now: () => new Date(baseTime + elapsed),
    runSource: async (source) => {
      sourceCalls.push(source.key);
      elapsed += 7_000;
      return { status: "complete" };
    },
    readFreshness: async () => ({
      drive: { last_successful_run_at: ++freshnessReads === 1
        ? "2026-10-29T12:00:00.000Z"
        : "2026-10-30T12:00:00.000Z" },
      mail: { last_successful_run_at: "2026-10-29T12:00:00.000Z" },
    }),
  });
  assert.equal(result.lock_wait_ms, 54_000);
  assert.deepEqual(sourceCalls, ["drive"], "only the source that fit inside the original deadline ran");
  assert.deepEqual(result.sources.map((source) => source.status), ["complete", "deferred"]);
  assert.match(result.sources[1].reason, /1-minute daily runtime budget was exhausted/iu);
});

test("daily CLI journals successful, refused, and failed runs with redacted source diagnostics", async () => {
  const { readFileSync } = await import("node:fs");
  const home = mkdtempSync(join(tmpdir(), "daily-observation-"));
  const manifestPath = join(home, "brain.manifest.json");
  writeFileSync(manifestPath, "{}\n");
  const privateDiagnostic = ["SYNTHETIC", "PRIVATE", "DIAGNOSTIC"].join("_");
  let decisions = 0;
  const options = {
    home, platform: "darwin", brainModule: {},
    buildPlan: async () => ({ ...plan, manifest_path: manifestPath }),
    now: () => new Date("2026-10-07T16:00:00.000Z"),
    acquireLock: () => ({ assertOwned() {}, release() {} }),
    readUpdateTransaction: () => null,
    readFreshness: async () => ({}), writeReceipt: () => {}, silent: true,
    runSource: async () => { decisions += 1; throw new Error(`source stopped: ${privateDiagnostic}`); },
  };
  const failed = await runDailyRefreshCli(manifestPath, options);
  assert.equal(decisions, 1, "the failed source was actually attempted");
  assert.equal(failed.status, "failed");
  const logPath = join(home, ".brain", "logs", plan.identity.id, "daily.log");
  let rows = readFileSync(logPath, "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(rows.at(-1).result, "failed");
  assert.equal(rows.at(-1).started_at, "2026-10-07T16:00:00.000Z");
  assert.doesNotMatch(JSON.stringify(rows), new RegExp(`${privateDiagnostic}|google_drive|fixtures`));
  assert.equal(rows.find((row) => row.kind === "source_failure")?.issue_code, "UNKNOWN");
  let reads = 0;
  const complete = await runDailyRefreshCli(manifestPath, {
    ...options,
    runSource: async () => { decisions += 1; },
    readFreshness: async () => ({ drive: { last_successful_run_at: ++reads === 1
      ? "2026-10-06T16:00:00.000Z" : "2026-10-07T16:00:00.000Z" } }),
  });
  assert.equal(complete.status, "complete", "the same CLI path has a green control");
  assert.equal(decisions, 2);
  let authorizationReads = 0;
  await assert.rejects(runDailyRefreshCli(manifestPath, {
    ...options, expectedDefinitionHash: "sha256:expected",
    inspectSchedule: () => { authorizationReads += 1; throw new Error("authorization denied"); },
  }), /authorization denied/);
  assert.equal(authorizationReads, 1, "the refusal reached schedule authorization");
  rows = readFileSync(logPath, "utf8").trim().split("\n").map(JSON.parse);
  assert.deepEqual(rows.filter((row) => row.kind !== "source_failure" && row.result !== "running")
    .map((row) => row.result), ["failed", "complete", "failed"]);
  assert.equal(rows.at(-1).error, "Daily refresh failed before completion. Inspect the schedule and source authorization.");
});

test("daily logs rotate at a fixed bound, stay private, and refuse links or failed ACLs", async () => {
  const fs = await import("node:fs");
  const { appendDailyObservation, readDailyObservation, DAILY_LOG_MAX_BYTES } = await import("../operations/daily-refresh-observation.mjs");
  const home = mkdtempSync(join(tmpdir(), "daily-log-retention-"));
  const identity = { id: "v1-fixture" };
  const row = { started_at: "2026-10-07T16:00:00.000Z", completed_at: "2026-10-07T16:01:00.000Z", result: "complete", error: null };
  let paths;
  for (let i = 0; i < 600; i += 1) paths = appendDailyObservation(identity, row, { home, platform: "darwin" });
  assert.ok(fs.statSync(paths.history_path).size > 0, "the rotation threshold was reached");
  for (const path of [paths.log_path, paths.history_path]) {
    assert.ok(fs.statSync(path).size <= DAILY_LOG_MAX_BYTES);
    if (process.platform !== "win32") assert.equal(fs.statSync(path).mode & 0o777, 0o600);
  }
  if (process.platform !== "win32") assert.equal(fs.statSync(paths.directory).mode & 0o777, 0o700);
  assert.equal(readDailyObservation(identity, { home }).record.result, "complete");
  fs.renameSync(paths.log_path, join(home, "retained.log"));
  fs.linkSync(join(home, "retained.log"), paths.log_path);
  assert.throws(() => appendDailyObservation(identity, row, { home }), /regular unlinked/);
  assert.equal(readDailyObservation(identity, { home }).unreadable, true);
  let aclCalls = 0;
  const windowsHome = mkdtempSync(join(tmpdir(), "daily-log-acl-"));
  const options = { home: windowsHome, platform: "win32", username: "fixture", environment: { SystemRoot: String.raw`C:\Windows` },
    runAcl: () => { aclCalls += 1; return { status: 5 }; } };
  assert.throws(() => appendDailyObservation(identity, row, options), /could not restrict/);
  assert.equal(aclCalls, 1, "the denied ACL reached the permissions boundary before writing");
  assert.equal(fs.existsSync(join(windowsHome, ".brain", "logs", identity.id, "daily.log")), false);
  appendDailyObservation(identity, row, { ...options, runAcl: () => { aclCalls += 1; return { status: 0 }; } });
  assert.equal(aclCalls, 3, "the green control restricts both directory and file");
});

for (const [scenario, runs, expectedError] of [
  ["recovered", [["failed", "One or more daily sources failed or did not prove freshness."], ["complete", null]], null],
  ["failed", [["failed", "Daily refresh failed before completion. Inspect the schedule and source authorization."],
    ["failed", "One or more daily sources failed or did not prove freshness."]], "One or more daily sources failed or did not prove freshness."],
  ["all complete", [["complete", null], ["complete", null]], null],
  ["no records", [], null],
  ["partial with an error", [["partial", "One or more daily sources failed or did not prove freshness."]], "One or more daily sources failed or did not prove freshness."],
  ["partial without an error", [["failed", "One or more daily sources failed or did not prove freshness."], ["partial", null]], null],
  ["complete with an error", [["complete", "One or more daily sources failed or did not prove freshness."]], null],
]) {
  test(`daily observation reports the newest run's error for ${scenario}`, async (t) => {
    const { dailyObservationStatus, readDailyObservation } = await import("../operations/daily-refresh-observation.mjs");
    const home = mkdtempSync(join(tmpdir(), "daily-last-error-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const options = { home, platform: "darwin" };
    for (const [index, [result, error]] of runs.entries()) {
      appendDailyObservation(plan.identity, {
        started_at: new Date(Date.UTC(2026, 0, index + 1)).toISOString(),
        completed_at: new Date(Date.UTC(2026, 0, index + 1, 1)).toISOString(),
        result,
        error,
      }, options);
    }
    assert.equal(readDailyObservation(plan.identity, options).last_error, expectedError);
    assert.equal(dailyObservationStatus(plan, { enabled: false }, null, true, options).last_error_line, expectedError);
  });
}

test("daily CLI records a planner authorization failure before source execution", async () => {
  const { readDailyObservation } = await import("../operations/daily-refresh-observation.mjs");
  const { dailyRefreshIdentity } = await import("../operations/daily-refresh-plan.mjs");
  const home = mkdtempSync(join(tmpdir(), "daily-plan-log-"));
  const manifestPath = join(home, "brain.manifest.json");
  const manifest = { client: { slug: "fixture" }, brain: { domain: "brain.example.invalid" } };
  writeFileSync(manifestPath, JSON.stringify(manifest));
  let planned = 0;
  const options = { home, platform: "darwin", principal: "uid:501", brainModule: {}, silent: true,
    buildPlan: async () => { planned += 1; throw new Error("authorization denied"); } };
  await assert.rejects(runDailyRefreshCli(manifestPath, options), /authorization denied/);
  assert.equal(planned, 1);
  const identity = dailyRefreshIdentity(manifest, options.principal);
  assert.equal(readDailyObservation(identity, { home }).record?.result, "failed");
  let reads = 0;
  let runs = 0;
  await runDailyRefreshCli(manifestPath, { ...options,
    buildPlan: async () => ({ ...plan, identity, manifest_path: manifestPath }),
    acquireLock: () => ({ assertOwned() {}, release() {} }),
    readUpdateTransaction: () => null,
    readFreshness: async () => ({ drive: { last_successful_run_at: ++reads === 1 ? "2026-10-08T12:00:00.000Z" : "2026-10-10T12:00:00.000Z" } }),
    runSource: async () => { runs++; }, writeReceipt: () => {},
  });
  assert.equal(runs, 1, "the green journal control executes verified work");
  assert.equal(readDailyObservation(identity, { home }).record.result, "complete");
});

test("daily log append refuses a live writer and recovers a proven dead writer", async () => {
  const fs = await import("node:fs");
  const { appendDailyObservation } = await import("../operations/daily-refresh-observation.mjs");
  const home = mkdtempSync(join(tmpdir(), "daily-log-lock-"));
  const identity = { id: "v1-fixture" };
  const row = { started_at: "2026-10-07T16:00:00.000Z", completed_at: "2026-10-07T16:01:00.000Z", result: "complete", error: null };
  const paths = appendDailyObservation(identity, row, { home, platform: "darwin" });
  const before = fs.readFileSync(paths.log_path, "utf8");
  const lockPath = join(paths.directory, "daily.lock");
  fs.writeFileSync(lockPath, `${process.pid}\n`, { mode: 0o600 });
  let inspected = 0;
  assert.throws(() => appendDailyObservation(identity, row, { home, platform: "darwin",
    processAlive: (pid) => { inspected += 1; assert.equal(pid, process.pid); return true; },
  }), /another writer/);
  assert.equal(inspected, 1, "the live holder was checked before refusal");
  assert.equal(fs.readFileSync(paths.log_path, "utf8"), before);
  appendDailyObservation(identity, row, { home, platform: "darwin",
    processAlive: (pid) => { inspected += 1; assert.equal(pid, process.pid); return false; },
  });
  assert.equal(inspected, 2, "the dead-writer control reached the same decision");
  assert.equal(fs.readFileSync(paths.log_path, "utf8"), before + before);
  assert.equal(fs.existsSync(lockPath), false);
});

test("daily receipt distinguishes a measured partial refresh from a transient failure", async () => {
  for (const failed of [0, 1]) {
    let reads = 0, runs = 0;
    const result = await runDailyRefresh({
      plan,
      acquireLock: () => ({ assertOwned() {}, release() {} }),
      runSource: async () => { runs++; return {}; },
      readFreshness: async () => ({ drive: {
        last_successful_run_at: ++reads === 1 || failed
          ? "2026-10-06T12:00:00.000Z" : "2026-10-07T11:00:00.000Z",
        latest_run: { docs_added: 9, docs_updated: 22, docs_unchanged: 0, outcome: failed ? "failed" : "partial", docs_refused: 228, docs_failed: failed },
      } }),
      now: () => new Date("2026-10-07T12:00:00.000Z"),
    });
    assert.equal(runs, 1);
    assert.equal(reads, 2, "both freshness decisions reached");
    assert.equal(result.status, failed ? "failed" : "partial");
    assert.equal(result.sources[0].docs_refused, 228);
    assert.equal(result.sources[0].freshness_advanced, !failed);
  }
});

test("daily refresh preserves intentional exclusions reported by a successful loader", async () => {
  let reads = 0, runs = 0;
  const result = await runDailyRefresh({
    plan, acquireLock: () => ({ assertOwned() {}, release() {} }),
    runSource: async () => { runs++; return { excluded: 12 }; },
    readFreshness: async () => ({ drive: {
      last_successful_run_at: ++reads === 1 ? "2026-10-06T12:00:00.000Z" : "2026-10-07T11:00:00.000Z",
      latest_run: { docs_added: 1, docs_updated: 0, docs_unchanged: 0, outcome: "completed", docs_refused: 0, docs_failed: 0 },
    } }),
    now: () => new Date("2026-10-07T12:00:00.000Z"),
  });
  assert.equal(runs, 1);
  assert.equal(result.status, "partial");
  assert.equal(result.sources[0].docs_excluded, 12);
  assert.equal(result.sources[0].freshness_advanced, true);
});

test("daily CLI carries partial loader permission and durable refusal evidence through its default adapters", async () => {
  const { readDailyObservation, dailyObservationStatus } = await import("../operations/daily-refresh-observation.mjs");
  const directory = mkdtempSync(join(tmpdir(), "daily-partial-adapters-"));
  const manifestPath = join(directory, "brain.manifest.json");
  writeFileSync(manifestPath, "{}\n");
  const calls = [];
  let reads = 0;
  const result = await runDailyRefreshCli(manifestPath, {
    home: directory,
    silent: true,
    buildPlan: async () => ({ ...plan, manifest_path: manifestPath }),
    acquireLock: () => ({ assertOwned() {}, release() {} }),
    readUpdateTransaction: () => null,
    writeReceipt: () => {},
    now: () => new Date("2026-10-07T12:00:00.000Z"),
    brainModule: {
      cmdLoad: async (_path, options) => {
        calls.push(options);
        return { partial: 1, excluded: 2 };
      },
      cmdSources: async () => assert.fail("daily must not request the complete inventory"),
      readSourceFreshness: async () => ({ sources: [{ name: "drive", receipt: {
        last_successful_run_at: ++reads === 1 ? "2026-10-06T12:00:00.000Z" : "2026-10-07T11:00:00.000Z",
        latest_run: { docs_added: 9, docs_updated: 22, docs_unchanged: 0, outcome: "partial", docs_refused: 228, docs_failed: 0 },
      }, freshness: { state: "ok" } }] }),
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].allowPartialRefresh, true);
  assert.equal(calls[0].lifecycleLockHeld, true);
  assert.equal(reads, 2);
  assert.equal(result.status, "partial");
  assert.equal(result.sources[0].docs_refused, 228);
  assert.equal(result.sources[0].docs_excluded, 2);
  const observation = readDailyObservation(plan.identity, { home: directory });
  assert.equal(observation.record.result, "partial", "the successful partial run survives journal readback");
  assert.equal(observation.record.error, null, "omissions do not become a process failure");
  for (const exitCode of [0, 1]) {
    const status = dailyObservationStatus(plan, { enabled: false },
      { known: true, running: false, exit_code: exitCode }, true, { home: directory });
    assert.equal(status.last_result, exitCode === 0 ? "partial" : "failed",
      "native failure still overrides a successful partial receipt");
  }
});

test("a failed first refresh stays broken even without a previous success timestamp", async () => {
  const { dailyFreshnessRows } = await import("../brain.mjs");
  for (const state of ["broken", "ok"]) {
    const rows = dailyFreshnessRows({ sources: [{ key: "folder" }] }, { sources: [{
      name: "folder", freshness: { state }, receipt: { last_successful_run_at: null,
        latest_run: state === "broken" ? { outcome: "failed", docs_refused: 0, docs_failed: 1 } : null },
    }] });
    assert.equal(rows.length, 1, "the source joined the daily status decision");
    assert.equal(rows[0].current_state, state === "broken" ? "broken" : "unknown");
    assert.equal(rows[0].last_run_outcome, state === "broken" ? "failed" : "missing_history");
  }
});

// An advanced timestamp cannot override measured zero-work evidence.
for (const arm of [
  { name: "accepted", added: 1, unchanged: 0, refused: 228, failed: 0, expected: "partial" },
  { name: "unchanged", added: 0, unchanged: 3, refused: 0, failed: 0, expected: "complete" },
  { name: "all-refused", added: 0, unchanged: 0, refused: 228, failed: 0, expected: "failed" },
  { name: "empty", added: 0, unchanged: 0, refused: 0, failed: 0, expected: "failed" },
  { name: "failure", added: 1, unchanged: 0, refused: 0, failed: 1, expected: "failed" },
]) {
  test(`BOUNDARY daily verified work ${arm.name}`, async () => {
    let reads = 0, runs = 0;
    const receipts = [];
    const result = await runDailyRefresh({
      plan, acquireLock: () => ({ assertOwned() {}, release() {} }),
      runSource: async () => { runs++; return {}; },
      readFreshness: async () => ({ drive: {
        last_successful_run_at: ++reads === 1 ? "2026-10-06T12:00:00.000Z" : "2026-10-07T11:00:00.000Z",
        latest_run: { metrics_version: 1, outcome: arm.failed ? "failed" : arm.refused ? "partial" : "completed",
          docs_added: arm.added, docs_updated: 0, docs_unchanged: arm.unchanged,
          docs_refused: arm.refused, docs_failed: arm.failed },
      } }),
      writeReceipt: receipt => receipts.push(receipt),
      now: () => new Date("2026-10-07T12:00:00.000Z"),
    });
    assert.equal(runs, 1);
    assert.equal(reads, 2, "the source and both durable freshness reads were reached");
    assert.equal(receipts.length, 2);
    assert.equal(result.status, arm.expected);
    assert.equal(result.sources[0].freshness_advanced, arm.expected !== "failed");
  });
}

for (const platform of ["darwin", "win32"]) {
  for (const status of ["complete", "partial", "failed", "unexpected"]) {
    test(`${platform} daily observation preserves ${status} without inventing a source failure`, async () => {
      const { observeDailyRun, readDailyObservation, dailyObservationStatus, renderDailyObservation } =
        await import("../operations/daily-refresh-observation.mjs");
      const home = mkdtempSync(join(tmpdir(), "daily-result-"));
      let runs = 0;
      let aclCalls = 0;
      const now = () => new Date("2026-10-07T16:00:00.000Z");
      const options = { home, platform, now, username: "fixture",
        environment: { SystemRoot: String.raw`C:\Windows` },
        runAcl: () => { aclCalls += 1; return { status: 0 }; } };
      const receipt = { status };
      const result = await observeDailyRun(plan.identity, async () => { runs += 1; return receipt; }, options);
      assert.equal(runs, 1, "the runner reached the outcome decision");
      assert.equal(result, receipt, "observation preserves the runner receipt");
      if (platform === "win32") assert.equal(aclCalls, 4, "both journal writes reached directory and file ACLs");
      const observed = readDailyObservation(plan.identity, options);
      const expected = status === "unexpected" ? "failed" : status;
      assert.equal(observed.record.result, expected, "writer and reader agree on the outcome");
      assert.equal(observed.record.completed_at, now().toISOString());
      const schedule = dailyObservationStatus(plan, { enabled: false }, { known: true, exit_code: 0 }, true, options);
      assert.equal(schedule.last_result, expected, "status preserves the journal outcome");
      const lines = [];
      renderDailyObservation(schedule, (line) => lines.push(line));
      if (["complete", "partial"].includes(status)) {
        assert.equal(observed.record.error, null, "coverage omissions are not a process failure");
        assert.equal(schedule.last_error_line, null);
        assert.ok(lines.includes("Last daily error: none recorded"));
      } else {
        assert.equal(observed.record.error, "One or more daily sources failed or did not prove freshness.");
        assert.ok(lines.includes(`Last daily error: ${observed.record.error}`));
      }
      assert.ok(lines.includes(`Last daily result: ${status === "partial" ? "some updates finished; see each source below" : expected}`));
      const failedProcess = dailyObservationStatus(plan, { enabled: false }, { known: true, exit_code: 5 }, true, options);
      assert.equal(failedProcess.last_result, "failed", "a native process failure still overrides any journal result");
      assert.equal(failedProcess.last_error_line, "Daily process exited with code 5.");
    });
  }
}

for (const status of ["complete", "partial", "failed"]) {
  test(`daily journal preserves the production receipt for ${status} source coverage`, async () => {
    const { observeDailyRun, readDailyObservation } = await import("../operations/daily-refresh-observation.mjs");
    const before = "2026-10-06T12:00:00.000Z";
    const after = "2026-10-07T12:00:00.000Z";
    const plan = {
      ready: true, enabled: true, identity: { id: "v1-composed" }, manifest_path: "/fixtures/brain.manifest.json",
      sources: [{ key: "folder", class: "machine-pull", owner: "daily-task", status: "ready",
        run_key: "folder", source_names: ["folder"] }],
    };
    const home = mkdtempSync(join(tmpdir(), "observation-combined-"));
    const options = { home, platform: "darwin", now: () => new Date(after) };
    let readCalls = 0;
    let runCalls = 0;
    let writes = 0;
    const result = await observeDailyRun(plan.identity, () => runDailyRefresh({
      plan, acquireLock: () => ({ assertOwned() {}, release() {} }), now: options.now,
      runSource: async () => { runCalls += 1; return { status: "complete", partial: status === "partial" ? 1 : 0 }; },
      readFreshness: async () => ({ folder: {
        last_successful_run_at: readCalls++ === 0 ? before : status === "failed" ? before : after,
        latest_run: { outcome: status === "complete" ? "completed" : status,
          docs_added: 1, docs_updated: 0, docs_unchanged: 0,
          docs_refused: status === "partial" ? 3 : 0, docs_failed: status === "failed" ? 1 : 0 },
      } }),
      writeReceipt: () => { writes += 1; }, home, platform: "darwin",
    }), options);
    assert.equal(runCalls, 1, "the production source execution was reached");
    assert.equal(readCalls, 2, "freshness was checked before and after execution");
    assert.equal(writes, 2, "both source and aggregate receipts were written");
    if (status === "partial") {
      assert.equal(result.sources[0].freshness_advanced, true, "omissions accompany verified advancing freshness");
      assert.equal(result.status, result.sources[0].status, "aggregate retains the source outcome");
    }
    assert.equal(result.status, status, "production freshness decision reached expected outcome");
    const observed = readDailyObservation(plan.identity, options);
    assert.equal(observed.record.result, result.status, "process log must preserve the production receipt outcome");
    if (status !== "failed") assert.equal(observed.record.error, null);
    else assert.equal(observed.record.error, "One or more daily sources failed or did not prove freshness.");
  });
}

for (const evidence of ["changed", "quiet"]) {
  for (const outage of ["none", "before", "after", "both"]) {
    test(`inventory evidence ${evidence} with ${outage} outage never certifies unknown freshness`, async () => {
      const before = "2026-10-01T00:00:00.000Z";
      const now = "2026-10-02T00:00:00.000Z";
      const calls = [];
      const receipts = [];
      let reads = 0;
      const result = await runDailyRefresh({
        plan,
        acquireLock: () => ({ assertOwned() {}, release: () => calls.push("release") }),
        runSource: async source => { calls.push(source.key); return { status: "complete" }; },
        readFreshness: async () => {
          reads++;
          if (outage === "both" || (outage === "before" && reads === 1) || (outage === "after" && reads === 2)) {
            throw new Error("synthetic inventory outage");
          }
          return { drive: {
            kind: "drive",
            last_successful_run_at: evidence === "quiet" ? null : reads === 1 ? before : now,
            latest_run: reads === 1 ? null : {
              outcome: evidence === "quiet" ? "empty" : "success", walk_complete: true, metrics_version: 1,
              started_at: now, finished_at: now, files_seen: evidence === "quiet" ? 0 : 1,
              docs_added: evidence === "quiet" ? 0 : 1, docs_updated: 0, docs_unchanged: 0,
              docs_refused: 0, docs_failed: 0,
            },
          } };
        },
        writeReceipt: receipt => receipts.push(receipt),
        now: () => new Date(now),
      });
      assert.equal(reads, 2, "both inventory decisions were reached");
      assert.deepEqual(calls, ["drive", "release"], "the approved source ran within its lock");
      assert.equal(result.sources.length, 1, "the real execution produced a source receipt");
      const source = result.sources[0];
      assert.equal(receipts[0], source, "the source evidence reached the durable receipt writer");
      const known = outage === "none";
      assert.equal(source.check_verified, known, "unknown freshness cannot certify a provider check");
      assert.equal(source.no_change, known && evidence === "quiet", "unknown freshness cannot certify no change");
      assert.equal(source.freshness_advanced, known && evidence === "changed");
      assert.equal(source.last_check_at_after, known ? now : null);
      if (known) {
        assert.equal(result.status, "complete", "known evidence remains a green control");
        assert.equal(source.freshness_state, undefined);
      } else {
        assert.equal(source.freshness_state, "unknown");
        assert.equal(source.reason_code, "source_inventory_unavailable");
        assert.notEqual(result.status, "complete");
      }
    });
  }
}

test("inventory outages run eligible legs, retain holds and never claim fresh", async () => {
  for (const unavailable of [false, true]) {
    const calls = []; let reads = 0;
    const result = await runDailyRefresh({
      plan: { ...plan, sources: [...plan.sources,
        { key: "held", class: "machine-pull", owner: "daily-task", status: "skipped" }] },
      acquireLock: () => ({ assertOwned() {}, release: () => calls.push("release") }),
      runSource: async (source) => { calls.push(source.key); return { status: "complete" }; },
      readFreshness: async () => {
        reads++;
        if (unavailable) throw Object.assign(new Error("private detail"), { code: "source_inventory_unavailable" });
        return { drive: { last_successful_run_at: reads === 1 ? "2026-10-01T00:00:00Z" : "2026-10-02T00:00:00Z" } };
      },
      now: () => new Date("2026-10-02T00:00:00Z"),
    });
    assert.equal(reads, 2, "both freshness decisions were reached");
    assert.deepEqual(calls, ["drive", "release"], "eligible leg runs but held leg stays held");
    const source = result.sources.find((row) => row.source === "drive");
    assert.equal(source.freshness_advanced, !unavailable);
    if (unavailable) {
      assert.equal(source.freshness_state, "unknown");
      assert.equal(source.reason_code, "source_inventory_unavailable");
      assert.notEqual(result.status, "complete");
      assert.ok(!JSON.stringify(result).includes("private detail"));
      assert.equal(source.help, "https://financialbrain.ai/help/SOURCE_INVENTORY_UNAVAILABLE");
    }
  }
});

test("an inventory outage never bypasses a removal refusal and later eligible legs still run", async () => {
  const runs = []; let reads = 0;
  const result = await runDailyRefresh({
    plan: { ...plan, sources: [plan.sources[0], { ...plan.sources[0], key: "mail" }] },
    acquireLock: () => ({ assertOwned() {}, release() {} }),
    readFreshness: async () => { reads++; throw new Error("synthetic inventory outage"); },
    runSource: async (source) => {
      runs.push(source.key);
      if (source.key === "drive") throw Object.assign(new Error("synthetic removal approval required"), { code: "removal_approval_required" });
      return { status: "complete" };
    },
    now: () => new Date("2026-10-01T00:00:00.000Z"),
  });
  assert.deepEqual(runs, ["drive", "mail"], "both eligible execution decisions reached");
  assert.equal(reads, 2, "baseline and successful-leg freshness decisions reached");
  assert.equal(result.sources[0].status, "failed");
  assert.equal(result.sources[1].freshness_state, "unknown");
  assert.equal(result.status, "failed");
  assert.ok(result.sources.every((row) => row.freshness_advanced === false));
});

test("an explicit loader refusal cannot borrow an advancing freshness receipt", async () => {
  const outcomes = [];
  for (const status of ["complete", "refused"]) {
    let runs = 0; let reads = 0;
    const result = await runDailyRefresh({
      plan,
      acquireLock: () => ({ assertOwned() {}, release() {} }),
      runSource: async () => { runs++; return { status }; },
      readFreshness: async () => ({ drive: { last_successful_run_at: ++reads === 1
        ? "2026-10-01T00:00:00Z" : "2026-10-02T00:00:00Z" } }),
      now: () => new Date("2026-10-02T00:00:00Z"),
    });
    assert.equal(runs, 1, "the source execution decision was reached");
    assert.equal(reads, 2, "both receipt decisions were reached");
    outcomes.push([result.status, result.sources[0].freshness_advanced]);
  }
  assert.deepEqual(outcomes, [["complete", true], ["failed", false]]);
});

for (const kind of ["drive", "microsoft", "gmail", "calendar"]) {
  test(`quiet ${kind} daily refresh requires a current completed provider check`, async () => {
    const before = "2026-10-08T12:00:00.000Z";
    const now = "2026-10-10T12:00:00.000Z";
    const quiet = { outcome: "empty", walk_complete: true, provider_check_complete: true, metrics_version: 1,
      started_at: now, finished_at: now, files_seen: 0, docs_added: 0, docs_updated: 0,
      docs_unchanged: 0, docs_refused: 0, docs_failed: 0 };
    const arms = [
      ["complete", quiet, before, "complete"],
      ["incomplete", { ...quiet, walk_complete: false }, before, "failed"],
      ["error", { ...quiet, docs_failed: 1 }, before, "failed"],
      ["stale", { ...quiet, started_at: before, finished_at: before }, before, "failed"],
      ["replay", quiet, now, "failed"],
      ["future", { ...quiet, finished_at: "2026-10-11T12:00:00.000Z" }, before, "failed"],
      // Legacy full Drive walks and Gmail walks use walk_complete itself.
      ["missing boundary", { ...quiet, provider_check_complete: false }, before, ["drive", "gmail"].includes(kind) ? "complete" : "failed"],
    ];
    for (const [arm, latestRun, prior, expected] of arms) {
      let runs = 0;
      let reads = 0;
      const receipts = [];
      const result = await runDailyRefresh({
        plan: { ...plan, sources: [{ key: "mailbox", source_names: ["mailbox"], run_key: kind,
          class: "machine-pull", owner: "daily-task", status: "ready" }] },
        acquireLock: () => ({ assertOwned() {}, release() {} }),
        runSource: async () => { runs++; return { status: "complete" }; },
        readFreshness: async () => ({ mailbox: { kind, last_successful_run_at: before,
          latest_run: ++reads === 1 ? { finished_at: prior } : latestRun } }),
        writeReceipt: receipt => receipts.push(receipt), now: () => new Date(now),
      });
      assert.equal(runs, 1, `${arm}: selected source reached`);
      assert.equal(reads, 2, `${arm}: both evidence decisions reached`);
      assert.equal(receipts.length, 2, `${arm}: source and daily receipts written`);
      assert.equal(result.status, expected, arm);
      assert.equal(result.sources[0].check_verified, expected === "complete", arm);
      assert.equal(result.sources[0].no_change, expected === "complete", arm);
      assert.equal(result.sources[0].freshness_advanced, false, arm);
    }
  });
}


test("Gmail catch-up distinguishes recorded check time from unrecorded coverage", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "daily-gmail-date-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const manifestPath = join(home, "brain.manifest.json");
  writeFileSync(manifestPath, "{}\n");
  const gmailPlan = { ...plan, manifest_path: manifestPath, sources: [
    { ...plan.sources[0], key: "gmail", run_key: "gmail", source_names: ["gmail"] },
  ] };
  const before = "2026-12-04T15:00:00.000Z";
  const accepted = "2026-12-05T15:00:00.000Z";
  const checked = "2026-12-05T15:01:00.000Z";

  for (const expected of ["deferred", "failed", "complete"]) {
    await t.test(expected, async () => {
      let windows = 0;
      let now = Date.parse(accepted) - 1000;
      let inventory = { kind: "gmail", last_successful_run_at: before };
      const lines = [];
      const result = await runDailyRefreshCli(manifestPath, {
        home, platform: "darwin", brainModule: {}, buildPlan: () => gmailPlan,
        now: () => new Date(now), readUpdateTransaction: () => null,
        acquireLock: () => ({ assertOwned() {}, release() {} }),
        writeReceipt() {}, log: line => lines.push(line), readFreshness: () => ({ gmail: inventory }),
        runSource() {
          if (++windows === 1) {
            inventory = { ...inventory, last_successful_run_at: accepted };
            return { status: "partial", more_history: true, gmail_window_stalled: expected === "deferred" };
          }
          now = Date.parse(checked);
          inventory = { ...inventory, latest_run: {
            outcome: "empty", metrics_version: 1, walk_complete: true, provider_check_complete: expected === "complete",
            started_at: checked, finished_at: checked, files_seen: 0,
            docs_added: 0, docs_updated: 0, docs_unchanged: 0, docs_refused: 0, docs_failed: 0,
          } };
          return { status: "complete", loaded: 1 };
        },
      });
      assert.equal(windows, expected === "deferred" ? 1 : 2);
      const source = result.sources[0];
      assert.equal(source.status, expected);
      const line = lines.find(value => /^(?:OK|Catching up|Needs you): Gmail/.test(value));
      if (expected === "complete") {
        assert.equal(source.check_verified, true);
        assert.equal(source.freshness_advanced, true);
        assert.equal(source.no_change, false);
        assert.equal(source.last_check_at_after, checked);
        assert.equal(line, `OK: Gmail is up to date. Checked ${ownerTime(checked, gmailPlan.timezone)}.`);
      } else {
        assert.match(line, /Needs you: Gmail/u, "stalled or incomplete work has no verified progress");
      }
      assert.doesNotMatch(line, /caught up through \d/u);
    });
  }
});

test("iMessage quiet check proves this daily invocation without advancing accepted work", async () => {
  const { dailyFreshnessRows } = await import("../brain.mjs");
  const prior = "2026-07-06T08:00:00.000Z";
  const finished = "2026-07-07T08:01:00.000Z";
  const latest = { outcome: "empty", metrics_version: 1, walk_complete: true,
    started_at: "2026-07-07T08:00:00.000Z", finished_at: finished,
    files_seen: 4, docs_added: 0, docs_updated: 0, docs_unchanged: 0, docs_refused: 0, docs_failed: 0 };
  let reads = 0, runs = 0, ticks = 0;
  const receipts = [];
  const chatPlan = { ...plan, sources: [{ ...plan.sources[0], key: "sample-chat", run_key: "imessage" }] };
  const result = await runDailyRefresh({
    plan: chatPlan, acquireLock: () => ({ assertOwned() {}, release() {} }),
    runSource: async () => { runs++; return { status: "complete" }; },
    readFreshness: async () => ({ "sample-chat": { kind: "imessage", last_successful_run_at: prior,
      latest_run: ++reads === 1 ? { ...latest, started_at: prior, finished_at: prior } : latest } }),
    writeReceipt: receipt => receipts.push(receipt),
    now: () => new Date(Date.parse(latest.started_at) - 60000 + ticks++ * 60000),
  });
  assert.equal(runs, 1);
  assert.equal(reads, 2);
  assert.equal(receipts.length, 2, "execution and both durable observations reached the decision");
  assert.equal(result.status, "complete");
  assert.equal(result.sources[0].check_verified, true);
  assert.equal(result.sources[0].no_change, true);
  assert.equal(result.sources[0].freshness_advanced, false);
  assert.equal(result.sources[0].last_successful_run_at_after, prior);
  assert.equal(result.sources[0].last_check_at_after, finished);
  const rows = dailyFreshnessRows(chatPlan, { as_of: "2026-07-07T08:20:00.000Z", sources: [{
    name: "sample-chat", kind: "imessage", freshness: { state: "ok" },
    receipt: { status: "ready", last_successful_run_at: prior, last_check_at: finished, latest_run: latest },
  }] });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].last_run_outcome, "no_change");
  assert.equal(rows[0].current_state, "checked");
});


// A loaded Windows stack run exceeded 30 seconds although isolated reruns
// passed. Allow four times that budget for startup; keep every canary check.
const canaryChildTimeoutMs = (platform) => platform === "win32" ? 120_000 : 30_000;

test("daily home canary gives Windows startup headroom and preserves other platform budgets", () => {
  assert.equal(canaryChildTimeoutMs("win32"), 120_000);
  assert.equal(canaryChildTimeoutMs("darwin"), 30_000);
  assert.equal(canaryChildTimeoutMs("linux"), 30_000);
});

test("daily CLI suites keep the ambient home log canary byte-identical", () => {
  const sandbox = mkdtempSync(join(tmpdir(), "daily-home-guard-"));
  const canaryHome = join(sandbox, "home-sealed");
  const fixtures = join(sandbox, "fixtures");
  const canaryDirectory = join(canaryHome, ".brain", "logs");
  const canaryLog = join(canaryDirectory, "v1-0123456789abcdef", "daily.log");
  const row = {
    started_at: "2026-11-01T00:00:00.000Z", completed_at: "2026-11-01T00:01:00.000Z",
    result: "complete", error: null,
  };
  mkdirSync(join(canaryDirectory, "v1-0123456789abcdef"), { recursive: true, mode: 0o700 });
  mkdirSync(fixtures, { mode: 0o700 });
  writeFileSync(canaryLog, `${JSON.stringify({ schema_version: 1, ...row })}\n`, { mode: 0o600 });

  // This is a disposable stand-in for the host home. Never inspect host logs.
  // Keep it writable so missing home injections reach the real append or
  // directory-creation decision on every host, including Windows.
  // Windows PowerShell startup (the 0.4.38 .brain ACL probe) creates an empty
  // %USERPROFILE%\AppData\Roaming. Skip exactly that empty pair and nothing else;
  // any file or other folder under AppData still changes the listing.
  const powershellProfileStub = (path) => {
    if (process.platform !== "win32" || path !== join(canaryHome, "AppData")) return false;
    const appData = lstatSync(path);
    if (!appData.isDirectory() || appData.isSymbolicLink()) return false;
    const names = readdirSync(path);
    if (names.length !== 1 || names[0] !== "Roaming") return false;
    const roaming = lstatSync(join(path, "Roaming"));
    return roaming.isDirectory() && !roaming.isSymbolicLink() && readdirSync(join(path, "Roaming")).length === 0;
  };
  const listing = () => {
    const entries = [];
    const visit = (directory) => {
      for (const name of readdirSync(directory).sort()) {
        const path = join(directory, name);
        if (powershellProfileStub(path)) continue;
        const info = lstatSync(path);
        assert.ok(info.isDirectory() || info.isFile(), "the canary contains only owned plain entries");
        entries.push({ path: relative(canaryHome, path), mode: info.mode,
          size: info.isFile() ? info.size : null, mtime: info.mtimeMs,
          sha256: info.isFile() ? createHash("sha256").update(readFileSync(path)).digest("hex") : null });
        if (info.isDirectory()) visit(path);
      }
    };
    visit(canaryHome);
    return JSON.stringify(entries);
  };
  const before = listing();
  const environment = {
    HOME: canaryHome, USERPROFILE: canaryHome, APPDATA: canaryHome, LOCALAPPDATA: canaryHome,
    TMPDIR: fixtures, TMP: fixtures, TEMP: fixtures,
    BRAIN_LIFECYCLE_LOCK_ROOT: join(fixtures, "machine-locks"),
    XDG_CONFIG_HOME: join(fixtures, "config"), XDG_CACHE_HOME: join(fixtures, "cache"),
    XDG_DATA_HOME: join(fixtures, "data"), BRAIN_NO_WRANGLER_LOGIN: "1",
  };
  for (const key of ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "WINDIR"]) {
    if (process.env[key] !== undefined) environment[key] = process.env[key];
  }
  const cases = [
    {
      file: "test/daily-refresh-run.test.mjs", pass: 8,
      // Select every affected fixture explicitly so the guard never selects itself.
      pattern: "^(?:daily refresh still reclaims a stale dead lifecycle owner|daily owner copy keeps lock busy|daily owner copy preserves each closed provider|a restarted scheduled runner|a recovery fence created|the runner accepts only Node-path drift|the runner names a missing registered Node binary|the runner refuses a present non-executable registered Node)",
      logs: [
        ["daily-run-recovery-", ["running", "deferred"]],
        ["daily-run-recovery-race-", ["running", "deferred"]],
        ["daily-run-node-drift-", ["running", "complete", "running", "deferred", "running", "failed"]],
        ["daily-run-node-missing-", ["running", "failed"]],
        ["daily-run-node-unusable-", ["running", "failed"]],
      ],
    },
    {
      file: "test/daily-refresh-scheduler.test.mjs", pass: 1,
      pattern: "^scheduled execution reuses the installed ownership plan before checking its hash$",
      logs: [["daily-shared-plan-", ["running", "complete"]]],
    },
  ];
  try {
    for (const suite of cases) {
      const child = spawnSync(process.execPath, ["--test", "--test-reporter=tap",
        `--test-name-pattern=${suite.pattern}`, suite.file], {
        cwd: fileURLToPath(new URL("../", import.meta.url)), env: environment,
        encoding: "utf8", timeout: canaryChildTimeoutMs(process.platform), windowsHide: true,
      });
      assert.equal(child.error, undefined, "the selected suite started");
      assert.equal(child.signal, null, "the selected suite completed without a signal");
      assert.equal(child.status, 0, "the selected suite passed using injected source and scheduler adapters");
      assert.equal(Number(child.stdout.match(/^# pass (\d+)\r?$/mu)?.[1]), suite.pass,
        "every selected real-code decision ran, including the successful sibling");
      assert.equal(listing(), before, "the selected suite left the ambient home log listing and bytes unchanged");

      for (const [prefix, results] of suite.logs) {
        const directories = readdirSync(fixtures).filter(name => name.startsWith(prefix) &&
          // The recovery and recovery-race fixtures have overlapping prefixes.
          (prefix !== "daily-run-recovery-" || !name.startsWith("daily-run-recovery-race-")));
        assert.equal(directories.length, 1, "the expected fixture was actually created");
        const logs = join(fixtures, directories[0], ".brain", "logs");
        const allIdentities = readdirSync(logs);
        const identities = allIdentities.filter(name => readdirSync(join(logs,name)).includes("daily.log"));
        for (const name of allIdentities.filter(name => !identities.includes(name))) {
          assert.equal(name, suite.file === "test/daily-refresh-scheduler.test.mjs" ? "v1-0123456789abcdef" : "v1-0123456789abcdef", "the injected plan owns the additional progress directory");
          const ran = results.includes("complete");
          assert.deepEqual(readdirSync(join(logs, name)).sort(), ran ? ["active.json", "progress.json"] : ["progress.json"],
            "only the progress ledger and the active marker of a run reaching a source belong here");
          if (ran) {
            const marker = JSON.parse(readFileSync(join(logs, name, "active.json"), "utf8"));
            assert.equal(marker.identity, name);
            assert.equal(marker.source, null, "a completed source clears its active marker");
            assert.deepEqual(Object.keys(marker).sort(), ["identity", "observed_at", "source", "started_at"]);
          }
        }
        assert.equal(identities.length, 1, "the real journal writer reached its explicit fixture home");
        const records = readFileSync(join(logs, identities[0], "daily.log"), "utf8")
          .trim().split("\n").map(JSON.parse);
        assert.deepEqual(records.map(record => record.result), results,
          "fixture logs prove every observation append, with distinct successful and refused outcomes");
      }
    }

    appendDailyObservation(plan.identity, row, { home: canaryHome, platform: "darwin" });
    assert.notEqual(listing(), before, "the bad control reached the real writer and changed the canary listing");

    // The PowerShell profile tolerance is exact: the empty pair is ignored on
    // Windows, and any content under it is still caught on every platform.
    const roaming = join(canaryHome, "AppData", "Roaming");
    const afterControl = listing();
    mkdirSync(roaming, { recursive: true });
    if (process.platform === "win32") assert.equal(listing(), afterControl, "only an empty AppData\\Roaming is tolerated");
    const stubOnly = listing();
    writeFileSync(join(roaming, "unexpected"), "x");
    assert.notEqual(listing(), stubOnly, "content under AppData\\Roaming still changes the canary listing");
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test("daily reconciles missing Messages capture after releasing its lifecycle lease", async (t) => {
  const sandbox = mkdtempSync(join(tmpdir(), "daily-messages-"));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));
  const manifestPath = join(sandbox, "brain.manifest.json");
  const events = [];
  writeFileSync(manifestPath, JSON.stringify({ corpora: { imessage: { enabled: true } } }));
  const result = await runDailyRefreshCli(manifestPath, {
    home: sandbox,
    platform: "darwin",
    buildPlan: () => ({ ...plan, sources: [] }),
    acquireLock: () => ({ assertOwned() {}, release: () => events.push("release") }),
    readUpdateTransaction: () => null,
    writeReceipt: () => {},
    silent: true,
    imessageRepair: {
      reserve: () => ({ assertOwned() {}, release() {} }),
      fence: () => null,
      optedIn: () => true,
      readWatermark: () => events.includes("catch-up") ? 2 : 1,
      install: () => events.push("install"),
      inspect: () => {
        events.push("inspect");
        return events.includes("install")
          ? { enabled: true, installed: true, loaded: true, exact: true }
          : { enabled: true, absent: true };
      },
      run: () => { events.push("catch-up"); return { highWater: 2, accepted: 1, complete: true }; },
    },
  });
  assert.deepEqual(events, ["release", "inspect", "install", "inspect", "catch-up"]);
  assert.equal(result.imessage_capture.status, "delivered");
});

const fixtureOutageDiagnostic = {
  stage: "request", failure_class: "temporary", http_status: 503,
  mode: "freshness", pages_read: 0, retry_exhausted: true,
};

for (const status of ["complete", "failed"]) {
  test(`daily attention preserves loader status ${status} with independently unknown freshness`, async () => {
    let runs = 0;
    let reads = 0;
    const failures = [];
    const result = await runDailyRefresh({
      plan,
      acquireLock: () => ({ assertOwned() {}, release() {} }),
      runSource: async () => { runs++; return { status }; },
      readFreshness: async () => {
        reads++;
        throw Object.assign(new Error("fixture outage"), { inventoryDiagnostic: fixtureOutageDiagnostic });
      },
      writeFailureLog: entry => failures.push(entry),
      now: () => new Date("2026-10-02T00:00:00.000Z"),
    });
    assert.equal(runs, 1);
    assert.equal(reads, 2);
    assert.equal(result.sources[0].status, status === "failed" ? "failed" : "unavailable");
    assert.equal(result.sources[0].freshness_state, "unknown");
    assert.equal(result.sources[0].check_verified, false);
    assert.equal(failures.length, 1);
    const attention = result.schedule_attention.join("\n");
    assert.match(attention, /run the source status check again/i);
    if (status === "failed") {
      assert.match(attention, /refresh failed or refused its work.*try this source again/i);
      assert.match(attention, /freshness is unknown/i);
    } else {
      assert.doesNotMatch(attention, /refresh failed/);
    }
  });
}

for (const afterFails of [false, true]) {
  test(`daily inventory diagnostics describe the latest failed observation (follow-up failed: ${afterFails})`, async () => {
    let reads = 0;
    const result = await runDailyRefresh({
      plan,
      acquireLock: () => ({ assertOwned() {}, release() {} }),
      runSource: async () => ({ status: "complete" }),
      readFreshness: async () => {
        reads++;
        if (reads === 1) throw Object.assign(new Error("fixture baseline outage"), { inventoryDiagnostic: fixtureOutageDiagnostic });
        if (afterFails) throw new Error("fixture unclassified outage");
        return {};
      },
      now: () => new Date("2026-10-02T00:00:00.000Z"),
    });
    assert.equal(reads, 2);
    assert.equal(result.sources[0].freshness_state, "unknown");
    assert.equal(result.sources[0].check_verified, false);
    assert.deepEqual(result.sources[0].freshness_diagnostic, afterFails ? undefined : fixtureOutageDiagnostic);
  });
}

// Same planner, fake clock and lease/turn store as the turnHarness above.
// The September receipt is 96 days old at the first December daily slot.
async function staleDailyHarness({ platform = "win32", keys = ["gmail", "google_drive", "calendar", "upload"],
  windowSize = 180, catchup = false, coveredPeers = false, runtimeMinutes = 45 } = {}) {
  const base = Date.parse("2026-12-09T09:00:00-07:00");
  const h = await turnHarness({ platform, keys, base, catchup });
  const due = { gmail: 960, google_drive: 192, calendar: 96, upload: 24 };
  const itemMs = { gmail: 3000, google_drive: 2000, calendar: 2000, upload: 5000 };
  const remaining = Object.fromEntries(keys.map(key => [key, due[key]]));
  const calls = [], inventory = {};
  for (const source of h.plan.sources) for (const name of source.source_names) {
    const covered = coveredPeers && source.key !== "gmail";
    if (covered) remaining[source.key] = 0;
    const at = covered ? new Date(base).toISOString() : "2026-09-04T09:00:00-07:00";
    inventory[name] = { kind: name, status: "ready", state: "ok", last_successful_run_at: at,
      latest_run: { outcome: "completed", started_at: at, finished_at: at, walk_complete: true,
        docs_added: 1, docs_refused: 0, docs_failed: 0 } };
  }
  h.options.plan = { ...h.plan, max_runtime_minutes: runtimeMinutes };
  h.options.readFreshness = () => structuredClone(inventory);
  h.options.runSource = async (source, { deadlineAt, assertOwned }) => {
    assertOwned();
    const started = h.options.now().getTime();
    const loaded = Math.min(remaining[source.key], source.key === "gmail" ? windowSize : Infinity,
      Math.max(0, Math.floor((deadlineAt - started) / itemMs[source.key])));
    remaining[source.key] -= loaded;
    h.advance(loaded * itemMs[source.key]);
    const at = h.options.now().toISOString();
    const more = remaining[source.key] > 0;
    calls.push({ key: source.key, started, deadlineAt, loaded, more, finished: Date.parse(at) });
    if (!more) for (const name of source.source_names) inventory[name] = {
      ...inventory[name], last_successful_run_at: loaded ? at : inventory[name].last_successful_run_at,
      last_check_at: at,
      latest_run: { outcome: loaded ? "completed" : "empty", started_at: new Date(started).toISOString(), finished_at: at,
        metrics_version: 1, provider_check_complete: true, walk_complete: true, files_seen: loaded,
        docs_added: loaded, docs_updated: 0, docs_unchanged: 0, docs_refused: 0, docs_failed: 0 },
    };
    return { status: more ? "partial" : "complete", more_history: more,
      entries: [{ key: source.run_key, status: more ? "partial" : "loaded" }] };
  };
  return { ...h, base, calls, remaining, inventory };
}

for (const platform of ["darwin", "win32"]) {
  test(`daily fair slot ${platform}: 96-day backlog checks peers in run 1 and Gmail by run 2`, async t => {
    const h = await staleDailyHarness({ platform });
    const home = mkdtempSync(join(tmpdir(), "daily-fair-slot-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const settings = { home, platform, username: "fixture", environment: { SystemRoot: "C:/Windows" },
      runAcl: () => ({ status: 0 }) };
    h.options.turnStore = dailyRefreshTurnStore(h.plan.identity, settings);
    const first = await h.run();
    const firstCalls = [...h.calls], firstRemaining = { ...h.remaining };
    const firstGmailFreshness = h.inventory.gmail.last_successful_run_at;
    assert.equal(h.options.turnStore.read().order.length, 4, "the first run actually saved its turn order");
    h.options.turnStore = dailyRefreshTurnStore(h.plan.identity, settings);
    const second = await h.run();
    const current = result => result.sources.filter(row => row.status === "complete" && row.check_verified === true).length;
    t.diagnostic(JSON.stringify({ run1_current: current(first), run2_current: current(second), firstRemaining }));
    assert.ok(firstCalls.filter(call => call.key === "gmail").length > 1, "real continuation decisions were reached");
    assert.deepEqual(first.sources.map(row => row.source), ["gmail", "drive", "calendar", "upload"], "manifest order stays intact");
    assert.equal(current(first), 3, "all waiting peers must be verified current after one daily run");
    assert.deepEqual(firstRemaining, { gmail: 360, google_drive: 0, calendar: 0, upload: 0 });
    assert.equal(first.sources[0].reason_code, "gmail_continuation_budget");
    assert.equal(first.sources[0].more_history, true);
    assert.equal(first.sources[0].freshness_advanced, false, "partial Gmail history cannot acquire a fresh receipt");
    assert.equal(firstGmailFreshness, "2026-09-04T09:00:00-07:00");
    assert.equal(h.inventory.gmail.last_successful_run_at, second.sources.find(row => row.source === "gmail").last_successful_run_at_after);
    assert.ok(firstCalls.every(call => call.finished <= h.base + 45 * 60_000));
    assert.equal(current(second), 4);
    assert.ok(Object.values(h.remaining).every(count => count === 0));
    assert.deepEqual([...new Set(h.calls.slice(firstCalls.length).map(call => call.key))],
      ["gmail", "google_drive", "calendar", "upload"], "the existing saved rotation is unchanged");
    for (const row of first.sources) assert.ok(
      row.reason_code !== "daily_runtime_budget" || second.sources.find(next => next.source === row.source)?.reason_code !== "daily_runtime_budget",
      "no source misses two successive slots");
    assert.equal(h.counts.locks, 2); assert.equal(h.counts.releases, 2);
  });
}

test("daily fair slot: Gmail alone retains every minute of the shared budget", async () => {
  const h = await staleDailyHarness({ keys: ["gmail"] });
  const first = await h.run();
  assert.equal(h.calls.length, 5, "five real Gmail windows use the whole slot");
  assert.ok(h.calls.every(call => call.deadlineAt === h.base + 45 * 60_000));
  assert.equal(h.calls.at(-1).finished - h.base, 45 * 60_000);
  assert.equal(h.remaining.gmail, 60);
  assert.equal(first.sources[0].more_history, true);
  const second = await h.run();
  assert.equal(h.remaining.gmail, 0);
  assert.equal(second.sources[0].check_verified, true);
  assert.equal(h.counts.reads, 0, "a sole source keeps its existing no-ordering-IO path");
});

test("daily fair slot: connector calls and continuation share Gmail's earlier deadline", async () => {
  const h = await staleDailyHarness({ windowSize: 1000 });
  const result = await h.run();
  const gmail = h.calls.filter(call => call.key === "gmail");
  assert.equal(gmail.length, 1, "continuation stops exactly at the connector deadline while shared time remains");
  assert.equal(gmail[0].deadlineAt, h.base + 30 * 60_000);
  assert.equal(gmail[0].finished, gmail[0].deadlineAt);
  assert.ok(h.calls.filter(call => call.key !== "gmail").every(call => call.deadlineAt === h.base + 45 * 60_000));
  assert.equal(result.sources.filter(row => row.check_verified).length, 3);
});

test("daily fair slot: completed and covered peers reserve no Gmail time", async () => {
  for (const coveredPeers of [false, true]) {
    const h = await staleDailyHarness({ keys: ["google_drive", "calendar", "upload", "gmail"], catchup: coveredPeers, coveredPeers });
    await h.run();
    const gmail = h.calls.filter(call => call.key === "gmail");
    assert.ok(gmail.length > 0, "the Gmail dispatch was reached");
    assert.ok(gmail.every(call => call.deadlineAt === h.base + 45 * 60_000));
    assert.equal(new Set(h.calls.map(call => call.key)).size, coveredPeers ? 1 : 4);
    assert.equal(h.calls.at(-1).finished, h.base + 45 * 60_000);
  }
});

test("daily fair slot: a short remaining slot still gives Gmail and its peers real work", async () => {
  const h = await staleDailyHarness({ runtimeMinutes: 1, windowSize: 1000 });
  const result = await h.run();
  assert.equal(h.calls[0].key, "gmail");
  assert.equal(h.calls[0].deadlineAt, h.base + 30_000, "reserve is capped at half the remaining shared slot");
  assert.equal(h.calls[0].loaded, 10);
  assert.equal(h.calls[1].key, "google_drive");
  assert.equal(h.calls[1].loaded, 15, "the reserved time reaches the next source");
  assert.ok(h.calls.every(call => call.finished <= h.base + 60_000));
  assert.ok(result.sources.every(row => row.check_verified !== true), "unfinished work remains incomplete");
});

const scheduledStart = Date.parse("2026-12-10T16:18:00Z");
const scheduledGmail = { key: "gmail", run_key: "gmail", class: "machine-pull", owner: "daily-task",
  enabled: true, status: "ready", source_names: ["gmail"] };
const scheduledDrive = { key: "google_drive", class: "held", owner: "none", enabled: true,
  status: "held", source_names: ["drive"], hold_reason: "Review the approved folders." };

for (const fixture of [
  { name: "disabled and independently managed sources", sources: [plan.sources[1], plan.sources[2],
    { key: "disabled", class: "disabled", owner: "none", enabled: false, status: "skipped" }], rows: [] },
  { name: "an owner hold", sources: [scheduledDrive], rows: ["held"] },
  { name: "a missing local Google connection", sources: [scheduledDrive, { ...scheduledGmail, status: "skipped",
    local_connection_required: true, reason: "Reconnect Google on this computer." }], rows: ["held", "skipped"] },
  { name: "the approved source was skipped at the loader's readiness check", sources: [scheduledGmail],
    load: { loaded: 0, skipped: 2, failed: 0, unavailable: 0,
      entries: [{ key: "gmail", status: "skipped" }, { key: "unselected", status: "skipped" }] }, rows: ["skipped"] },
  { name: "the soft deadline before dispatch", sources: [scheduledGmail], expired: true, rows: ["deferred"] },
  { name: "an unverified bank wake that used the slot", sources: [scheduledGmail,
    { key: "bank_feed", class: "server-managed", owner: "worker-cron", enabled: true, status: "skipped" }],
    bankWake: true, rows: ["partial", "deferred"] },
  { name: "cloud refresh ownership", sources: [scheduledGmail],
    load: { refresh_owner_deferred: true, owner_code: "cloud_owner" }, rows: ["deferred"] },
  { name: "unavailable inventory after a successful loader return", sources: [scheduledGmail],
    outage: true, load: { status: "complete" }, rows: ["unavailable"] },
  { name: "explicit loader refusal during an inventory outage", sources: [scheduledGmail],
    outage: true, load: { status: "refused" }, rows: ["failed"], status: "failed" },
  { name: "an explicit refusal that also starts a checkpoint cooldown", sources: [scheduledGmail],
    stalled: true, load: { status: "refused" }, rows: ["failed"], status: "failed" },
]) {
  test(`first scheduled run reports ${fixture.name} accurately`, async () => {
    let clock = scheduledStart, reads = 0;
    const calls = [], receipts = [];
    const progressKey = `sha256:${createHash("sha256").update(JSON.stringify(["gmail", "gmail", ["gmail"]])).digest("hex")}`;
    const priorProgress = { schema_version: 1, checkpoint_revision: null, phase: "unknown",
      last_provider_check_at: null, last_progress_at: null, queued_work: null, no_progress_count: 2,
      next_retry_at: null, reason_code: "checkpoint_unavailable" };
    const result = await runDailyRefresh({
      plan: { ...plan, cron: "0 9 * * *", timezone: "UTC", max_runtime_minutes: 1, sources: fixture.sources },
      scheduledInvocation: true,
      ...(fixture.bankWake ? { scheduledCatchup: { definitionHash: "sha256:fixture",
        attemptStore: { read: () => null, write() {} } } } : {}),
      ...(fixture.stalled ? { progressStore: { read: () => ({ identity: plan.identity.id,
        sources: { [progressKey]: priorProgress } }), write() {} } } : {}),
      acquireLock: () => ({ assertOwned() {}, release() {} }),
      now: () => new Date(clock),
      readFreshness: async () => {
        reads++;
        if (fixture.expired) clock += 60_000;
        if (fixture.outage) throw new Error("Synthetic source inventory outage");
        return {};
      },
      runBankFeed: async () => { assert.equal(fixture.bankWake, true); clock += 60_000; return { complete: true }; },
      runSource: async source => { calls.push(source.key); return fixture.load; },
      writeReceipt: receipt => receipts.push(receipt),
    });
    assert.deepEqual(calls, fixture.load ? ["gmail"] : []);
    if (fixture.load?.entries) assert.equal(reads, 1, "the skipped loader did not request a success readback");
    assert.deepEqual(result.sources.map(source => source.status), fixture.rows);
    assert.ok(result.sources.every(source => source.freshness_advanced === false));
    if (fixture.stalled) assert.ok(result.sources[0].progress.next_retry_at > clock);
    assert.deepEqual(receipts, [...result.sources, result]);
    assert.equal(result.status, fixture.status ?? "deferred");
  });
}
