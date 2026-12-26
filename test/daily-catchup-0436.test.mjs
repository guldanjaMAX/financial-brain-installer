import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildDailyRefreshDefinition, createNativeDailyRefreshAdapter, installDailyRefreshSchedule, observedWindowsContract } from "../operations/daily-refresh-scheduler.mjs";
import { latestDailySlot } from "../operations/daily-catchup.mjs";
import { dailyManifestContentHash, dailyRefreshIdentity } from "../operations/daily-refresh-plan.mjs";
import { runDailyRefreshCli } from "../operations/daily-refresh-run.mjs";
import { dailyCatchupAttemptStore, dailyObservationStatus, readDailyObservation, renderDailyObservation } from "../operations/daily-refresh-observation.mjs";
import { refreshDailyBankFeed } from "../operations/bank-feed-daily.mjs";
import { acquireBrainLifecycleLock } from "../operations/brain-lifecycle-lock.mjs";
import { isolatedLifecycleOptions } from "./fixtures/isolated-update-schedulers.mjs";
import { readSourceFreshness } from "../brain.mjs";
import { projectSourceFreshness } from "../worker/src/lib/source-inventory-merge.js";

const principal = "sid:S-1-5-21-100-200-300-1001";
const identity = { id: "v1-0123456789abcdef", principal };

test("DAILY-M1 and DAILY-M13: the new daily definition binds exactly one owner sign-in", () => {
  const sid = "S-1-5-21-100-200-300-1001";
  const definition = buildDailyRefreshDefinition({
    identity, manifest_path: "C:/Fixture/brain.json",
    cron: "0 9 * * *", enabled: true, ready: true, max_runtime_minutes: 45,
  }, { platform: "win32", nodePath: "C:/Fixture/node.exe", includeOwnerLogon: true });
  assert.match(definition.serialized, /<LogonTrigger>/u);
  assert.equal(definition.contract_version, 5);
  const exact = { dailyLogonOwnerSid: sid };
  assert.equal(observedWindowsContract(definition.serialized, exact).valid, true);
  assert.equal(observedWindowsContract(definition.serialized).valid, false);
  for (const xml of [
    definition.serialized.replace("<Delay>PT1M", "<Delay>PT2M"),
    definition.serialized.replace("<LogonTrigger>", '<LogonTrigger id="extra">'),
    definition.serialized.replace("</StartBoundary><Enabled>true", "</StartBoundary><Enabled>false"),
    definition.serialized.replace("<Delay>PT1M</Delay><UserId>" + sid, "<Delay>PT1M</Delay><UserId>S-1-5-18"),
    definition.serialized.replace("<LogonTrigger><Enabled>true", "<LogonTrigger><Enabled>false"),
    definition.serialized.replace("</LogonTrigger>", "</LogonTrigger><LogonTrigger/>"),
    definition.serialized.replace("</Exec>", "</Exec><Exec/>"),
  ]) assert.equal(observedWindowsContract(xml, exact).valid, false);
  const legacy = definition.serialized.replace(/<LogonTrigger>.*?<\/LogonTrigger>/u, "");
  assert.equal(observedWindowsContract(legacy).valid, true);
  assert.equal(observedWindowsContract(legacy, exact).valid, false);
});

test("DAILY-M5: Phoenix slots and daylight-saving gaps and folds use local dates", () => {
  for (const [zone, cron, instant, expected] of [
    ["America/Phoenix", "0 9 * * *", "2026-11-05T06:59:00Z", "2026-11-04T16:00:00.000Z"],
    ["America/Phoenix", "0 9 * * *", "2026-11-05T07:00:00Z", "2026-11-04T16:00:00.000Z"],
    ["America/Phoenix", "0 9 * * *", "2026-11-05T16:00:00Z", "2026-11-05T16:00:00.000Z"],
    ["Asia/Tokyo", "0 0 * * *", "2026-11-04T14:59:00Z", "2026-11-03T15:00:00.000Z"],
    ["Asia/Tokyo", "0 0 * * *", "2026-11-04T15:00:00Z", "2026-11-04T15:00:00.000Z"],
    ["Africa/Monrovia", "30 0 * * *", "1972-01-07T00:44:30Z", "1972-01-07T00:44:30.000Z"],
    ["America/New_York", "30 2 * * *", "2026-03-08T06:59:00Z", "2026-03-07T07:30:00.000Z"],
    ["America/New_York", "30 2 * * *", "2026-03-08T07:00:00Z", "2026-03-08T07:00:00.000Z"],
    ["America/New_York", "30 2 * * *", "2026-03-09T06:29:00Z", "2026-03-08T07:00:00.000Z"],
    ["America/New_York", "30 1 * * *", "2026-11-01T05:29:00Z", "2026-10-31T05:30:00.000Z"],
    ["America/New_York", "30 1 * * *", "2026-11-01T05:30:00Z", "2026-11-01T05:30:00.000Z"],
    ["America/New_York", "30 1 * * *", "2026-11-01T06:15:00Z", "2026-11-01T05:30:00.000Z"],
    ["America/New_York", "30 1 * * *", "2026-11-02T06:29:00Z", "2026-11-01T05:30:00.000Z"],
  ]) assert.equal(latestDailySlot({ timezone: zone, cron }, new Date(instant)), expected, instant);
});

function complete(at) {
  return { kind: "drive", status: "ready", state: "ok", last_successful_run_at: at,
    latest_run: { outcome: "completed", started_at: at, finished_at: at, walk_complete: true,
      docs_added: 1, docs_refused: 0, docs_failed: 0 } };
}

function quiet(at) {
  return { kind: "calendar", status: "ready", state: "ok", last_check_at: at,
    latest_run: { outcome: "empty", started_at: at, finished_at: at, metrics_version: 1,
      provider_check_complete: true, walk_complete: true, files_seen: 0, docs_added: 0,
      docs_updated: 0, docs_unchanged: 0, docs_refused: 0, docs_failed: 0 } };
}

function fixture(t) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "daily-catchup-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const path = join(home, "brain.json");
  const manifest = { brain: { domain: "fixture.invalid" } };
  const identity = dailyRefreshIdentity(manifest, principal);
  writeFileSync(path, JSON.stringify(manifest));
  const source = { key: "drive", run_key: "drive", source_names: ["first", "second"],
    class: "machine-pull", owner: "daily-task", status: "ready" };
  const plan = { identity, manifest_path: path, manifest_path_hash: "sha256:" + "a".repeat(64),
    manifest_content_hash: dailyManifestContentHash(manifest), source_plan_hash: "sha256:" + "c".repeat(64),
    cron: "0 9 * * *", timezone: "America/Phoenix", max_runtime_minutes: 45,
    enabled: true, ready: true, sources: [source, { key: "bank_feed", enabled: true, class: "server-managed" }] };
  const platform = "win32";
  const definitionOptions = { platform, nodePath: "C:/Fixture/node.exe", ...windowsNodeEvidence };
  const f = { home, path, plan, time: "2026-11-05T18:00:00.000Z", inventory: {},
    calls: { inspect: 0, lock: 0, sources: 0, bank: 0, freshness: 0 }, receipts: [] };
  const definition = buildDailyRefreshDefinition(plan, { ...definitionOptions, includeOwnerLogon: true });
  f.definition = definition;
  f.definitionOptions = definitionOptions;
  f.xml = definition.serialized;
  const native = createNativeDailyRefreshAdapter({
    platform, home, environment: { SystemRoot: "C:/Windows" },
    spawn(_command, args) {
      assert.equal(args[0], "/Query");
      if (args.includes(f.definition.retry.name)) return { status: 0, stdout: f.definition.retry.serialized };
      f.calls.inspect++;
      return { status: 0, stdout: f.xml };
    },
  });
  const schedulerAdapter = { read: native.read, runtime: () => ({
    known: true, running: false, exit_code: 0, last_run_at: "2026-11-05T16:00:00.000Z",
  }) };
  const safeOptions = {
    platform, home, username: "owner", environment: { SystemRoot: "C:/Windows" },
    runAcl(_command, [target]) { assert.ok(target.startsWith(home)); return { status: 0 }; },
  };
  f.store = dailyCatchupAttemptStore(identity, safeOptions);
  f.lease = options => acquireBrainLifecycleLock({
    ...options, ...isolatedLifecycleOptions(home), platform: process.platform,
  });
  f.run = (overrides = {}) => runDailyRefreshCli(path, {
    ...safeOptions, principal, silent: true, definitionOptions, schedulerAdapter,
    expectedDefinitionHash: f.definition.definition_hash, buildPlan: () => plan,
    brainModule: {
      async cmdLoad(_path, options) {
        assert.equal(options.lifecycleLockHeld, true);
        options.assertOwned();
        assert.deepEqual(options.flags, { only: "drive" });
        f.calls.sources++;
        if (f.loader) await f.loader();
        f.inventory = { ...f.inventory, first: complete(f.time), second: complete(f.time) };
        return { status: "complete" };
      },
      async refreshDailyBankFeed() {
        f.calls.bank++;
        f.inventory = { ...f.inventory, bank_activity: { kind: "bank_activity", status: "ready", state: "ok",
          last_successful_run_at: f.time } };
        return { complete: true };
      },
      readSourceFreshness: f.readSourceFreshness,
    },
    acquireLock(options) { f.calls.lock++; return f.lease(options); },
    readUpdateTransaction: () => f.recovery,
    readFreshness: f.readSourceFreshness ? undefined : () => { f.calls.freshness++; return f.inventory; },
    writeReceipt(receipt) { f.receipts.push(receipt); },
    now: () => new Date(f.time),
    ...overrides,
  });
  return f;
}

const windowsNodeEvidence = {
  nodePathExists: () => true,
  nodeRealpath: path => path,
  nodePathStat: () => ({ isFile: () => true }),
  nodePathAccess: () => {},
};

test("DAILY-R1-M2: the Windows fixture reaches native readback and execution with a synthetic executable", async t => {
  const f = fixture(t);
  assert.equal((await f.run()).status, "complete");
  assert.deepEqual(f.calls, { inspect: 2, lock: 1, sources: 1, bank: 1, freshness: 3 });
});

test("DAILY-R1-M1: projected single and collected freshness pages suppress only a covered slot", async t => {
  for (const [mode, covered] of [["single", true], ["collected", true], ["collected", false], ["single", false]]) {
    await t.test(`${mode}, ${covered ? "covered" : "stale"}`, async sub => {
      const f = fixture(sub);
      const at = covered ? f.time : "2026-11-04T18:00:00.000Z";
      f.inventory = { first: complete(at), second: quiet(at),
        bank_activity: { kind: "bank_activity", status: "ready", state: "ok", last_successful_run_at: at } };
      const as_of = f.time;
      const snapshot = "a".repeat(64);
      let requests = 0;
      f.readSourceFreshness = (path, options) => {
        f.calls.freshness++;
        return readSourceFreshness(path, {
          ...options,
          resolveAdminKey: () => randomUUID(),
          async fetchImpl(_url, init) {
            requests++;
            const payload = JSON.parse(init.body);
            assert.equal(payload.mode, "freshness");
            const rows = Object.entries(f.inventory).map(([name, { kind, state, ...receipt }]) => ({
              name, kind, source_id: name, registered: true, freshness: { state, coverage: {} }, receipt,
              storage: { physical_documents: 0, logical_documents: 0 },
              readability: { readable_documents: 0 },
              provenance: { missing_subfields: [], source_identity: {}, extraction: {}, lineage: {} },
              recovery_plan: { blocking_signals: [], candidate_documents: 0 },
            }));
            if (mode === "single") return Response.json({
              contract_version: 3, kind: "source_freshness", as_of, sources: projectSourceFreshness(rows),
            });
            const complete = payload.cursor !== undefined;
            if (complete) assert.equal(payload.cursor, "next");
            return Response.json({
              contract_version: 3, kind: "source_freshness_scan", as_of, snapshot,
              complete, truncated: !complete, cursor: complete ? null : "next",
              scan: { page: complete ? 2 : 1, scanned: complete ? 0 : 1, limit: 1 },
              sources: complete ? rows.slice(1) : rows.slice(0, 1), families: [],
            });
          },
        });
      };
      const result = await f.run();
      assert.equal(f.calls.inspect, 2);
      assert.equal(f.calls.lock, 1);
      assert.equal(result.reason_code, covered ? "daily_slot_already_checked" : undefined);
      assert.equal(result.status, covered ? "deferred" : "complete");
      assert.deepEqual(f.calls, { inspect: 2, lock: 1, sources: covered ? 0 : 1, bank: covered ? 0 : 1,
        freshness: covered ? 1 : 3 });
      assert.equal(requests, f.calls.freshness * (mode === "collected" ? 2 : 1));
      assert.equal(f.receipts.length, covered ? 0 : 3);
    });
  }
});

test("DAILY-M2, M3 and M4: one missed backlog, then a covered slot, under the production loader seam", async t => {
  const f = fixture(t);
  assert.equal(observedWindowsContract(f.xml, { dailyLogonOwnerSid: principal.slice(4) }).valid, true);
  f.inventory = { first: complete("2026-10-28T18:00:00.000Z"), second: complete("2026-10-28T18:00:00.000Z") };
  assert.equal((await f.run()).status, "complete");
  assert.deepEqual(f.calls, { inspect: 2, lock: 1, sources: 1, bank: 1, freshness: 3 });
  assert.equal(f.store.read().slot, "2026-11-05T16:00:00.000Z");
  const receipts = f.receipts.length;
  f.time = "2026-11-05T18:02:00.000Z";
  const routeEvents = [];
  const covered = await f.run({
    acquireLock(options) {
      f.calls.lock++;
      const lease = f.lease(options);
      return { ...lease, release() { lease.release(); routeEvents.push("release"); } };
    },
    brainModule: { async resumeClaudeRouteAfterCommand() { routeEvents.push("proof"); } },
  });
  assert.equal(covered.reason_code, "daily_slot_already_checked");
  assert.deepEqual(routeEvents, ["release", "proof"]);
  assert.deepEqual(f.calls, { inspect: 4, lock: 2, sources: 1, bank: 1, freshness: 4 });
  assert.equal(f.receipts.length, receipts);
  assert.equal(readDailyObservation(f.plan.identity, { home: f.home }).record.reason_code, covered.reason_code);
  delete f.inventory.second;
  assert.equal((await f.run()).status, "complete", "the loader obtains fresh evidence for the missing leg");
  assert.equal(f.calls.sources, 2);
  assert.equal(f.calls.bank, 1);
});

test("a covered scheduled Drive slot still reports the calendar held for review", async t => {
  const f = fixture(t);
  const reason = "Review the calendar selection before enabling automatic imports.";
  f.plan.sources[1] = { key: "google_calendar", enabled: true, class: "held",
    source_names: ["calendar"], hold_reason: reason };
  const checkedAt = "2026-11-05T17:00:00.000Z";
  f.inventory = { first: complete(checkedAt), second: complete(checkedAt) };
  const output = [];
  const result = await f.run({ silent: false, log: line => output.push(line) });
  assert.equal(result.status, "partial");
  assert.equal(f.calls.sources, 0);
  assert.equal(f.calls.bank, 0);
  assert.deepEqual(result.sources.map(({ source, status, reason_code, reason }) =>
    ({ source, status, reason_code, reason })), [
    { source: "calendar", status: "held", reason_code: "source_held", reason },
  ]);
  assert.deepEqual(f.receipts, [result.sources[0], result]);
  assert.ok(output.includes(`Needs you: calendar: ${reason}`));
});

test("a verified replacement with a new approved leg still reaches the loader", async t => {
  const f = fixture(t);
  assert.equal((await f.run()).status, "complete");
  f.plan.sources[0].source_names.push("third");
  f.plan.source_plan_hash = "sha256:" + "d".repeat(64);
  f.definition = buildDailyRefreshDefinition(f.plan, { ...f.definitionOptions, includeOwnerLogon: true });
  f.xml = f.definition.serialized;
  f.time = "2026-11-05T18:01:00.000Z";
  f.loader = () => { f.inventory = { ...f.inventory, third: complete(f.time) }; };
  assert.equal((await f.run()).status, "complete");
  assert.equal(f.calls.sources, 2);
  assert.equal(f.calls.freshness, 5);
});

test("DAILY-M6 and M7: current quiet proof is validated for each approved leg", async t => {
  for (const [label, makeRow] of [
    ["quiet", quiet],
    ["arbitrary timestamp", at => ({ kind: "calendar", status: "ready", state: "ok", last_check_at: at })],
    ["partial", at => ({ ...complete(at), latest_run: { ...complete(at).latest_run, outcome: "partial" } })],
    ["owner review", at => ({ ...complete(at), state: "review" })],
    ["future", () => complete("2026-11-05T19:00:00.000Z")],
    ["missing", () => undefined],
  ]) await t.test(label, async sub => {
    const f = fixture(sub);
    f.inventory = { first: complete(f.time), second: makeRow(f.time),
      bank_activity: { kind: "bank_activity", status: "ready", state: "ok", last_successful_run_at: f.time } };
    f.time = "2026-11-05T18:05:00.000Z";
    const result = await f.run();
    assert.equal(f.calls.lock, 1);
    assert.equal(f.calls.inspect, 2);
    assert.ok(f.calls.freshness >= 1);
    assert.equal(result.reason_code === "daily_slot_already_checked", label === "quiet");
    assert.equal(f.calls.sources, label === "quiet" ? 0 : 1);
    assert.equal(f.calls.bank, 0);
  });
});

test("DAILY-M8, M9 and M14: concurrent start defers and failed or crashed attempts expire", async t => {
  const f = fixture(t);
  let entered, finish;
  const started = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { finish = resolve; });
  f.loader = async () => {
    assert.equal(f.calls.sources, 1, "a duplicate must never enter the loader");
    entered();
    await gate;
    throw Object.assign(new Error("synthetic network failure"), { code: "NETWORK_UNREACHABLE" });
  };
  const first = f.run();
  await started;
  try {
    assert.equal(f.store.read().outcome, "started");
    const receipts = f.receipts.length;
    assert.equal((await f.run()).reason_code, "brain_lifecycle_busy");
    assert.deepEqual(f.calls, { inspect: 3, lock: 2, sources: 1, bank: 1, freshness: 2 });
    assert.equal(f.receipts.length, receipts, "the active writer keeps custody of runner receipts");
    assert.equal(readDailyObservation(f.plan.identity, { home: f.home }).record.result, "running");
  } finally { finish(); }
  const failed = await first;
  assert.equal(failed.status, "partial");
  assert.equal(failed.sources[1].issue_code, "NETWORK_UNREACHABLE");
  assert.equal(failed.sources[1].freshness_advanced, false);
  const attempt = f.store.read();
  assert.equal(attempt.outcome, "incomplete");
  f.store.write({ ...attempt, outcome: "started" });
  f.time = "2026-11-05T18:14:59.000Z";
  assert.equal((await f.run()).reason_code, "daily_slot_retry_cooldown");
  assert.equal(f.calls.sources, 1);
  assert.equal(readDailyObservation(f.plan.identity, { home: f.home }).source_failures[0].issue_code, "NETWORK_UNREACHABLE");
  f.time = "2026-11-05T18:15:00.000Z";
  f.loader = null;
  assert.equal((await f.run()).status, "complete");
  assert.equal(f.calls.sources, 2);
});

test("DAILY-M10 and M11: off, foreign, update-fenced and held-lock arms reach their custody decisions", async t => {
  const f = fixture(t);
  f.plan.enabled = false;
  let installs = 0;
  const adapter = {
    read: () => null,
    install: () => { installs++; throw new Error("unexpected install"); },
  };
  assert.throws(() => installDailyRefreshSchedule(f.plan, { platform: "win32", adapter }), /enabled, ready/u);
  assert.equal(installs, 0);
  await assert.rejects(f.run(), { code: "daily_schedule_definition_obsolete" });
  assert.equal(f.calls.sources, 0);
  f.plan.enabled = true;
  f.xml = f.xml.replaceAll(f.plan.identity.id, "v1-9999999999999999");
  await assert.rejects(f.run(), /foreign schedule/u);
  assert.equal(f.calls.inspect, 2);
  f.xml = f.definition.serialized;
  f.recovery = true;
  assert.equal((await f.run()).reason_code, "update_recovery_required");
  assert.deepEqual(f.calls, { inspect: 4, lock: 1, sources: 0, bank: 0, freshness: 0 });
  f.recovery = false;
  const holder = f.lease({ manifestPath: f.path, operation: "update" });
  try {
    assert.equal((await f.run({ lockNow: () => 0, sleep: async () => {} })).reason_code, "brain_lifecycle_busy");
    assert.equal(f.calls.lock, 30);
    assert.equal(f.calls.bank, 0);
  } finally { holder.release(); }
  assert.equal((await f.run()).status, "complete");
  assert.equal(f.calls.sources, 1);
});

// Fixed-seed ordering exercises each sibling with the same assertions.
function generatedRows(rows) {
  let seed = 0x4362b9;
  return rows.map(row => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return { row, seed };
  }).sort((a, b) => a.seed - b.seed).map(({ row }) => row);
}

test("R2 scheduled contention retries unrelated leases and records an exhausted deferral", async t => {
  for (const [platform, operation] of generatedRows(
    ["win32", "darwin"].flatMap(platform => ["update", "load"].map(operation => [platform, operation])),
  )) await t.test(`${platform} ${operation}`, async sub => {
    for (const releaseOnRetry of [false, true]) await sub.test(releaseOnRetry ? "holder releases" : "wait exhausts", async arm => {
      const f = fixture(arm);
      const holder = f.lease({ manifestPath: f.path, operation });
      let waited = 0;
      const options = {
        lockNow: () => 0,
        sleep: async ms => { waited += ms; if (releaseOnRetry && waited === ms) holder.release(); },
      };
      let result;
      try {
        if (platform === "darwin") {
          const definitionOptions = { platform, nodePath: join(f.home, "node") };
          const definition = buildDailyRefreshDefinition(f.plan, definitionOptions);
          Object.assign(options, { platform, definitionOptions, expectedDefinitionHash: definition.definition_hash,
            inspectSchedule() {
              f.calls.inspect++;
              return { installed: true, enabled: true, plan_matches_registered_definition: true,
                state: { owned: true, definition } };
            },
          });
        }
        result = await f.run(options);
      } finally { if (!releaseOnRetry || !waited) holder.release(); }
      assert.ok(f.calls.lock > 0, "the real lease decision was reached");
      assert.equal(f.calls.inspect, releaseOnRetry ? 2 : 1, "the registered definition was checked");
      assert.equal(waited, releaseOnRetry ? 2_000 : 55_000);
      assert.equal(result.lock_wait_ms, waited);
      assert.equal(f.calls.sources, releaseOnRetry ? 1 : 0);
      assert.equal(result.status, releaseOnRetry ? "complete" : "deferred");
      assert.equal(readDailyObservation(f.plan.identity, { home: f.home }).record?.result, result.status);
      assert.equal(f.receipts.at(-1)?.status, result.status);
      if (!releaseOnRetry) {
        assert.equal(result.reason_code, "brain_lifecycle_busy");
        assert.equal(f.calls.freshness, 0);
        assert.equal(f.store.read(), null);
      }
    });
  });
});

test("R2 scheduled bank health requires slot proof and retries only uncovered work", async t => {
  const slot = "2026-11-05T16:00:00.000Z";
  for (const [label, invalid] of generatedRows([
    ["pre-slot", { last_successful_run_at: "2026-11-05T15:59:00.000Z" }],
    ["future", { last_successful_run_at: "2026-11-05T16:22:00.000Z" }],
    ["missing", { last_successful_run_at: null }], ["malformed", { last_successful_run_at: "invalid" }],
    ["review", { state: "review" }], ["unready", { status: "pending" }],
    ["wrong kind", { kind: "calendar", ...quiet(slot) }],
    ["no row", null],
  ])) await t.test(label, async sub => {
    for (const covered of [false, true]) await sub.test(covered ? "slot proved" : "slot unproved", async arm => {
      const f = fixture(arm);
      f.time = "2026-11-05T16:01:00.000Z";
      const bankRow = date => ({ kind: "bank_activity", status: "ready", state: "ok", last_successful_run_at: date });
      let projection = covered ? bankRow(slot) : invalid && { ...bankRow(slot), ...invalid };
      let health;
      const run = () => f.run({ runBankFeed: async () => {
        health = await refreshDailyBankFeed({
          base: "https://fixture.invalid", now: () => Date.parse(f.time),
          async request(url) {
            if (url.endsWith("/health")) return Response.json({ status: "ok" });
            if (url.endsWith("/status")) return Response.json({ configured: true, connections: [{
              status: "connected", health: { last_successful_sync_at:
                Number.isFinite(Date.parse(projection?.last_successful_run_at)) ? projection.last_successful_run_at : slot },
            }] });
            assert.ok(url.endsWith("/sync"));
            f.calls.bank++;
            f.inventory.bank_activity = projection;
            return Response.json({ ran: 0, items: [] });
          },
        });
        return health;
      } });
      const first = await run();
      assert.equal(f.calls.inspect, 2);
      assert.equal(f.calls.lock, 1);
      assert.equal(f.calls.bank, 1, "the real bank wake decision was reached");
      assert.equal(health.complete, true, "bank health and slot coverage are distinct");
      const firstAttempt = f.store.read();
      f.time = "2026-11-05T16:02:00.000Z";
      const cooldown = await run();
      const bankCallsDuringCooldown = f.calls.bank;
      f.time = "2026-11-05T16:20:00.000Z";
      projection = bankRow(f.time);
      const next = await run();
      assert.equal(f.calls.sources, 1, "covered machine legs were never replayed");
      assert.equal(first.status, covered ? "complete" : "partial");
      assert.equal(first.sources[0].status, covered ? "complete" : "partial");
      assert.equal(first.sources[0].reason_code, covered ? "bank_safety_net_checked" : "bank_slot_unverified");
      assert.equal(firstAttempt.outcome, covered ? "complete" : "incomplete");
      assert.equal(cooldown.reason_code, covered ? "daily_slot_already_checked" : "daily_slot_retry_cooldown");
      assert.equal(bankCallsDuringCooldown, 1);
      assert.equal(f.calls.bank, covered ? 1 : 2);
      assert.equal(next.status, covered ? "deferred" : "complete");
      assert.equal((await run()).reason_code, "daily_slot_already_checked");
    });
  });
});

test("an expired daily heartbeat with a live PID records a busy deferral", async t => {
  const f = fixture(t);
  const holder = f.lease({ manifestPath: f.path, operation: "daily-refresh" });
  const observedAt = Date.now();
  t.after(() => holder.release());
  const acquireLock = offset => options => f.lease({
    ...options, now: () => new Date(observedAt + offset), isOwnerAlive: () => true,
  });

  await f.run({ acquireLock: acquireLock(0) });
  assert.equal(f.receipts.length, 0, "a fresh daily heartbeat preserves the active writer's receipt");
  assert.equal(readDailyObservation(f.plan.identity, { home: f.home }).record, null);

  const result = await f.run({
    acquireLock: acquireLock(31 * 60_000), lockNow: () => 0, sleep: async () => {},
  });
  assert.equal(result.reason_code, "brain_lifecycle_busy");
  assert.equal(f.receipts.at(-1)?.reason_code, "brain_lifecycle_busy");
  assert.equal(readDailyObservation(f.plan.identity, { home: f.home }).record?.result, "deferred");
  holder.assertOwned();
  assert.equal(f.calls.sources + f.calls.bank, 0);
});

test("a recycled PID leaves a visible deferral and explains the next run", async t => {
  const f = fixture(t);
  const holder = f.lease({ manifestPath: f.path, operation: "daily-refresh" });
  t.after(() => holder.release());
  const ownerPath = join(holder.accountPath || holder.path, "owner.json");
  const owner = JSON.parse(readFileSync(ownerPath, "utf8"));
  writeFileSync(ownerPath, JSON.stringify({ ...owner, process_instance: "process-lifetime:previous-fixture" }));
  const output = [];
  const result = await f.run({ silent: false, log: line => output.push(line),
    lockNow: () => 0, sleep: async () => {} });
  assert.equal(result.reason_code, "daily_lock_pid_reused");
  assert.equal(f.receipts.at(-1)?.reason_code, result.reason_code);
  assert.equal(readDailyObservation(f.plan.identity, { home: f.home }).record?.reason_code, result.reason_code);
  assert.match(output.join("\n"), /process ID was reused.*next scheduled run/i);
  const status = dailyObservationStatus(f.plan, { enabled: true }, null, true, { home: f.home });
  assert.equal(status.reason_code, result.reason_code);
  const statusOutput = [];
  renderDailyObservation(status, line => statusOutput.push(line));
  assert.match(statusOutput.join("\n"), /process ID was reused.*next scheduled run/i);
  assert.equal(f.calls.sources + f.calls.bank, 0);
});

test("a different process at the recorded PID can be reclaimed after the heartbeat expires", async t => {
  const f = fixture(t);
  const holder = f.lease({ manifestPath: f.path, operation: "daily-refresh" });
  const ownerPath = join(holder.accountPath || holder.legacyPath || holder.path, "owner.json");
  const owner = JSON.parse(readFileSync(ownerPath, "utf8"));
  holder.release();
  const publishOwner = (path, bytes, options) => {
    const staleOwner = { ...JSON.parse(bytes), pid: 1234567, process_start: "win32:134047800000000000" };
    writeFileSync(path, JSON.stringify(staleOwner), options);
  };
  const abandoned = f.lease({ manifestPath: f.path, operation: "daily-refresh", publishOwner });
  t.after(() => { try { abandoned.release(); } catch {} });
  const recorded = JSON.parse(readFileSync(ownerPath, "utf8"));
  assert.equal(recorded.pid, 1234567);
  const observedAt = Date.now();
  const contender = offset => options => f.lease({ ...options,
    now: () => new Date(observedAt + offset), isOwnerAlive: () => true,
    identifyProcess: () => "win32:134047801000000000",
  });
  assert.equal((await f.run({ acquireLock: contender(0) })).reason_code, "daily_lock_pid_reused");
  assert.equal(f.calls.sources, 0);
  writeFileSync(ownerPath, JSON.stringify({ ...recorded, process_start: "unreadable" }));
  const unknown = await f.run({
    acquireLock: contender(31 * 60_000), lockNow: () => 0, sleep: async () => {},
  });
  assert.equal(unknown.reason_code, "brain_lifecycle_busy", "malformed evidence cannot authorize reclaim");
  assert.equal(f.calls.sources, 0);
  writeFileSync(ownerPath, JSON.stringify(recorded));
  assert.equal((await f.run({ acquireLock: contender(31 * 60_000) })).status, "complete");
  assert.equal(f.calls.sources, 1);
});

test("scheduled bank readback tolerates small server clock skew only after the wake", async t => {
  for (const [offset, status] of [[3_000, "complete"], [5_000, "complete"], [5_001, "partial"]]) {
    await t.test(String(offset), async arm => {
      const f = fixture(arm);
      f.inventory.bank_activity = {
        kind: "bank_activity", status: "ready", state: "ok",
        last_successful_run_at: new Date(Date.parse(f.time) + offset).toISOString(),
      };
      const result = await f.run({ runBankFeed: async () => {
        f.calls.bank++;
        return { complete: true };
      } });
      assert.equal(f.calls.bank, 1, "future-dated evidence cannot suppress the wake");
      assert.equal(result.status, status);
      assert.equal(f.store.read().outcome, status === "complete" ? "complete" : "incomplete");
    });
  }
});

test("an all-due refusal remains failed and a manual run still attempts covered sources", async t => {
  const f = fixture(t);
  f.plan.sources.pop();
  f.loader = () => { throw Object.assign(new Error("synthetic network failure"), { code: "NETWORK_UNREACHABLE" }); };
  const failed = await f.run();
  assert.equal(failed.status, "failed");
  assert.equal(failed.sources[0].issue_code, "NETWORK_UNREACHABLE");
  assert.equal(failed.sources[0].freshness_advanced, false);
  assert.equal(f.calls.sources, 1);
  f.inventory = { first: complete(f.time), second: complete(f.time) };
  assert.equal((await f.run()).reason_code, "daily_slot_already_checked");
  assert.equal(f.calls.sources, 1);
  assert.equal(readDailyObservation(f.plan.identity, { home: f.home }).source_failures[0].issue_code, "NETWORK_UNREACHABLE");
  f.time = "2026-11-05T18:01:00.000Z";
  f.loader = null;
  assert.equal((await f.run({ expectedDefinitionHash: undefined })).status, "complete");
  assert.equal(f.calls.sources, 2);
});

test("a completed slot defers one hour of clock rewind without accepting future receipts", async () => {
  const { decideDailyCatchup } = await import("../operations/daily-catchup.mjs");
  const plan = { identity, source_plan_hash: "sources", cron: "33 3 * * *", timezone: "UTC" };
  const at = "2026-12-12T05:35:00.000Z";
  const options = { plan, definitionHash: "definition", sourceNames: ["drive"], inventory: {
    drive: { kind: "drive", status: "ready", state: "ok", last_successful_run_at: at,
      latest_run: { outcome: "completed", started_at: at, finished_at: at, walk_complete: true } },
  } };
  const attempt = { identity: identity.id, definition_hash: "definition", source_plan_hash: "sources",
    attempted_at: at, slot: latestDailySlot(plan, new Date(at)), outcome: "complete" };
  const check = (minutes, change = {}) => decideDailyCatchup({ ...options, attempt: { ...attempt, ...change },
    now: () => new Date(Date.parse(at) + minutes * 60_000) });
  assert.equal(check(60).reason, "daily_slot_already_checked");
  for (const change of [{ identity: "other" }, { source_plan_hash: "other" }, { definition_hash: "other" },
    { slot: "other" }, { outcome: "incomplete" }]) assert.equal(check(-60, change).coveredNames.size, 0);
  assert.equal(check(-61).coveredNames.size, 0);
  assert.deepEqual(check(-60), { reason: "daily_clock_rewind" });
  options.inventory.drive.state = "broken";
  assert.equal(check(-60).coveredNames.size, 0, "a broken source still reaches the loader");
});
