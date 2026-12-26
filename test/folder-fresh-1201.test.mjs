import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { buildConfiguredDailyPlan, cmdIngestLocal, cmdLoad, dailyFreshnessRows, splitStatements } from "../brain.mjs";
import { runDailyRefresh } from "../operations/daily-refresh-run.mjs";
import { appendDailySourceFailure, dailyObservationStatus, observeDailyRun, readDailyObservation, renderDailyObservation } from "../operations/daily-refresh-observation.mjs";
import { sourceSelfcheckRows } from "../operations/update-selfcheck.mjs";
import { dailySlotCovered } from "../operations/daily-catchup.mjs";
import { isolatedLifecycleOptions } from "./fixtures/isolated-update-schedulers.mjs";
import { providerNoChangeCheckAt } from "../worker/src/lib/source-receipt.js";
import { sourceInventory } from "../worker/src/lib/store-d1.js";
import worker from "../worker/src/index.js";

const BEFORE = "2026-11-29T12:00:00.000Z";
const NOW = "2026-12-01T12:00:00.000Z";
const quiet = { outcome: "empty", walk_complete: true, metrics_version: 1,
  started_at: NOW, finished_at: NOW, files_seen: 4, docs_added: 0, docs_updated: 0,
  docs_unchanged: 0, docs_refused: 0, docs_failed: 0 };
globalThis.fetch = async () => { throw new Error("unexpected network request"); };

function fixture(t) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(NOW) });
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "folder-fresh-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "brain.json"), JSON.stringify({ brain: { domain: "fixture.invalid" } }));
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  for (const name of readdirSync(new URL("../migrations/d1/", import.meta.url)).filter(n => n.endsWith(".sql")).sort()) {
    for (const statement of splitStatements(readFileSync(new URL(`../migrations/d1/${name}`, import.meta.url), "utf8"))) db.exec(statement);
  }
  db.exec("INSERT INTO install_state (id,client_slug,product_version,installed_at) VALUES (1,'fixture','0.0.0-test','2026-01-01')");
  const seen = { receipts: 0, inventories: 0, plans: 0, loads: 0, legs: 0 };
  const env = { STORAGE: "d1", ADMIN_KEY: "synthetic-folder-proof", SESSION_SIGNING_KEY: "ab".repeat(32), DB: {
    prepare(sql) {
      const shape = (args = []) => ({
        bind: (...values) => shape(values),
        all: async () => ({ results: db.prepare(sql).all(...args) }),
        first: async () => db.prepare(sql).get(...args) ?? null,
        run: async () => ({ meta: db.prepare(sql).run(...args) }),
      });
      return shape();
    },
    batch: async statements => Promise.all(statements.map(s => s.run())),
  } };
  const post = async body => {
    seen.receipts++;
    const response = await worker.fetch(new Request("https://fixture.invalid/api/admin/brain/source-receipt", {
      method: "POST", headers: { "Content-Type": "application/json", "X-Admin-Key": env.ADMIN_KEY },
      body: JSON.stringify(body),
    }), env, { waitUntil() {} });
    assert.equal(response.status, 200, "the real Worker receipt route was reached");
  };
  const inventory = async () => {
    seen.inventories++;
    const result = await sourceInventory(env, { now: Date.parse(NOW) });
    return { sources: result.rows, as_of: NOW };
  };
  return { root, db, seen, post, inventory };
}

// local_folder and upload are manifest keys; --path uses the same upload
// receipt. Exercise the real load/daily/Worker decisions with measured receipts,
// without requiring format packages, credentials, or a provider connection.
for (const [key, filesSeen] of [["local_folder", 4], ["local_folder", 0], ["upload", 4], ["upload", 0]]) {
  test(`${key}: complete ${filesSeen ? "no-change walk" : "empty folder"} is fresh in daily and checkup`, async t => {
    const f = fixture(t);
    const manifestPath = join(f.root, "brain.json");
    const source = "sample-folder";
    const m = { client: { slug: "fixture", timezone: "UTC" }, brain: { domain: "fixture.invalid" },
      corpora: { [key]: key === "upload" ? { enabled: true, folders: [{ path: f.root, source }] }
        : { enabled: true, path: f.root, source } },
      operations: { daily_refresh: { enabled: true, timezone: "UTC" } } };
    writeFileSync(manifestPath, JSON.stringify(m));
    await f.post({ source, kind: "upload", status: "ready", run_id: "prior", lane: "manual",
      started_at: BEFORE, completed_at: BEFORE, walk_complete: true, files_seen: 1,
      docs_added: 1, docs_updated: 0, docs_unchanged: 0, docs_refused: 0, docs_failed: 0 });
    f.db.prepare("UPDATE sources SET expected_refresh_seconds=86400 WHERE name=?").run(source);
    const commands = { ingestLocal: async () => {
      f.seen.legs++;
      await f.post({ source, kind: "upload", status: "ready", run_id: "quiet", lane: "manual",
        started_at: NOW, completed_at: NOW, walk_complete: true, files_seen: filesSeen,
        docs_added: 0, docs_updated: 0, docs_unchanged: 0, docs_refused: 0, docs_failed: 0 });
      return { created: 0, updated: 0, unchanged: 0 };
    } };
    f.seen.plans++;
    const plan = await buildConfiguredDailyPlan(m, manifestPath, {
      commands, existingSchedulerOwners: [], principal: "uid:fixture", platform: "darwin", localTimezone: "UTC",
    });
    assert.equal(plan.sources.filter(row => row.status === "ready").length, 1);
    let inventoryError;
    const result = await observeDailyRun(plan.identity, () => runDailyRefresh({
      plan, now: () => new Date(NOW), acquireLock: () => ({ assertOwned() {}, release() {} }),
      runSource: async selected => {
        f.seen.loads++;
        const loaded = await cmdLoad(manifestPath, { commands, flags: { only: selected.run_key }, log() {},
          lifecycleLockOptions: isolatedLifecycleOptions(f.root) });
        assert.equal(loaded.entries.find(row => row.key === key).refreshSucceeded, true);
        assert.equal(loaded.loaded, 1, "a selected source loaded, even though zero documents changed");
        return loaded;
      },
      readFreshness: async () => {
        try {
          return Object.fromEntries((await f.inventory()).sources.map(row => [row.name,
            { kind: row.kind, status: row.receipt.status, state: row.freshness.state, ...row.receipt }]));
        } catch (error) { inventoryError = error; throw error; }
      },
      writeReceipt() {},
    }), { home: f.root, now: () => new Date(NOW) });
    if (inventoryError) throw inventoryError;
    assert.equal(f.seen.plans, 1);
    assert.equal(f.seen.loads, 1);
    assert.equal(f.seen.legs, 1);
    assert.equal(f.seen.receipts, 2);
    assert.equal(f.seen.inventories, 2, "both daily evidence decisions were reached");
    assert.equal(result.status, "complete", JSON.stringify(result));
    assert.equal(result.sources[0].check_verified, true);
    assert.equal(result.sources[0].no_change, true);
    assert.equal(result.sources[0].freshness_advanced, false, "a check does not invent accepted work");
    const inventory = await f.inventory();
    const row = inventory.sources.find(row => row.name === source);
    assert.equal(row.receipt.latest_run.outcome, "empty");
    assert.equal(row.receipt.last_successful_run_at, BEFORE);
    assert.equal(row.receipt.last_check_at, NOW);
    assert.equal(row.receipt.complete_history_through, null, "a quiet check does not create history proof");
    assert.notEqual(row.freshness.coverage.history.state, "complete");
    assert.equal(row.freshness.state, "ok");
    assert.equal(sourceSelfcheckRows(inventory, providerNoChangeCheckAt)[0].ok, true);
    assert.equal(dailyFreshnessRows(plan, inventory)[0].current_state, "checked");
    assert.equal(readDailyObservation(plan.identity, { home: f.root }).record.result, "complete");
    assert.equal(f.db.prepare("SELECT count(*) AS n FROM documents").get().n, 0, "no document was imported or removed");
  });
}

for (const [label, mutation] of [
  ["unfinished walk", { walk_complete: false }], ["failed mid-walk", { outcome: "failed", docs_failed: 1 }],
  ["error", { error: "INGEST_FAILED" }], ["refusal", { refusal_reason: "INPUT_REFUSED" }],
  ["refused document", { docs_refused: 1 }], ["missing metrics", { metrics_version: 0 }],
  ["invalid count", { files_seen: -1 }], ["stale receipt", { started_at: BEFORE, finished_at: BEFORE }],
  ["future receipt", { finished_at: "2026-12-02T12:00:00.000Z" }],
]) {
  test(`folder ${label} cannot certify daily freshness`, async () => {
    let runs = 0, reads = 0;
    const latest = { ...quiet, ...mutation };
    const result = await runDailyRefresh({
      plan: { enabled: true, ready: true, identity: { id: "v1-0123456789abcdef" }, max_runtime_minutes: 45, sources: [{
        key: "local_folder", run_key: "local_folder", source_names: ["sample-folder"],
        class: "machine-pull", owner: "daily-task", status: "ready" }] },
      now: () => new Date(NOW), acquireLock: () => ({ assertOwned() {}, release() {} }),
      runSource: async () => { runs++; return { status: "complete" }; },
      readFreshness: async () => ({ "sample-folder": { kind: "upload", last_successful_run_at: BEFORE,
        latest_run: ++reads === 1 ? { finished_at: BEFORE } : latest } }),
    });
    assert.equal(runs, 1, "selected execution was reached");
    assert.equal(reads, 2, "both observations reached the proof decision");
    assert.equal(result.status, "failed");
    assert.equal(result.sources[0].check_verified, false);
  });
}

test("a missing folder still fails through the local loader and daily decision", async t => {
  const f = fixture(t);
  let attempts = 0;
  const result = await runDailyRefresh({
    plan: { enabled: true, ready: true, identity: { id: "v1-0123456789abcdef" }, max_runtime_minutes: 45, sources: [{
      key: "local_folder", run_key: "local_folder", source_names: ["sample-folder"],
      class: "machine-pull", owner: "daily-task", status: "ready" }] },
    now: () => new Date(NOW), acquireLock: () => ({ assertOwned() {}, release() {} }),
    runSource: async () => {
      attempts++;
      return cmdIngestLocal({}, join(f.root, "brain.json"), { path: join(f.root, "missing"), source: "sample-folder" });
    },
    readFreshness: async () => ({ "sample-folder": { kind: "upload", latest_run: quiet } }),
  });
  assert.equal(attempts, 1, "the real local loader checked the missing path");
  assert.equal(result.status, "failed");
  assert.match(result.sources[0].detail, /no such folder/);
  assert.equal(f.seen.receipts, 0, "missing root failed before any receipt or credential lookup");
});

for (const partialFiles of [[], [{ rel: "sample.txt" }]]) {
  test(`an unreadable ${partialFiles.length ? "subdirectory" : "root"} fails before credentials or writes`, async t => {
    const f = fixture(t);
    let walks = 0, credentials = 0;
    // Inject the filesystem's EACCES result at the existing walker seam, so
    // this remains deterministic under elevated and sandboxed test runners.
    const result = await runDailyRefresh({
      plan: { enabled: true, ready: true, identity: { id: "v1-0123456789abcdef" }, max_runtime_minutes: 45, sources: [{
        key: "local_folder", run_key: "local_folder", source_names: ["sample-folder"],
        class: "machine-pull", owner: "daily-task", status: "ready" }] },
      now: () => new Date(NOW), acquireLock: () => ({ assertOwned() {}, release() {} }),
      runSource: () => cmdIngestLocal({}, join(f.root, "brain.json"), { path: f.root, source: "sample-folder" }, {
        withSourceIngestLock: async (_options, run) => run({ assertOwned() {} }),
        ingestLib: async () => ({ walk: () => {
          walks++;
          return { files: partialFiles, skipped: [{ reason: "directory could not be read: EACCES",
            reason_code: "directory_read_failed", scope: "directory" }], complete: false };
        } }),
        resolveAdminKey: () => { credentials++; throw new Error("unexpected credential lookup"); },
        postSourceReceipt: () => { throw new Error("unexpected write"); },
      }),
      readFreshness: async () => ({ "sample-folder": { kind: "upload", latest_run: quiet } }),
    });
    assert.equal(walks, 1, JSON.stringify(result.sources[0]));
    assert.equal(result.status, "failed");
    assert.match(result.sources[0].detail, /folder could not be read completely/);
    assert.equal(credentials, 0);
    assert.equal(f.seen.receipts, 0);
  });
}

test("the owner reads which folder is missing or shut after a daily run, and its path stays private", async t => {
  const f = fixture(t);
  const manifestPath = join(f.root, "brain.json");
  const shut = join(f.root, "private-marker shut");
  mkdirSync(shut);
  writeFileSync(manifestPath, JSON.stringify({ client: { slug: "fixture", timezone: "UTC" }, brain: { domain: "fixture.invalid" },
    corpora: { upload: { enabled: true, folders: [{ path: join(f.root, "private-marker gone"), source: "letters" }, { path: shut, source: "scans" }] } } }));
  const identity = { id: "v1-0123456789abcdef" }, now = () => new Date(NOW), lines = [];
  const plan = { enabled: true, ready: true, identity, manifest_path: manifestPath, max_runtime_minutes: 45, cron: "0 6 * * *", timezone: "UTC",
    sources: [{ key: "upload", run_key: "upload", source_names: ["letters", "scans"], class: "machine-pull", owner: "daily-task", status: "ready" }] };
  let walks = 0;
  // The daily's own route: the real loader, the real journal and the real status text.
  const result = await observeDailyRun(identity, beginObservation => runDailyRefresh({ plan, now, beginObservation,
    acquireLock: () => ({ assertOwned() {}, release() {} }), readFreshness: async () => ({}),
    runSource: () => cmdLoad(manifestPath, { flags: { only: "upload" }, lifecycleLockHeld: true, allowPartialRefresh: true, dailyNow: now,
      log: line => lines.push(line), commands: { ingestLocal: (m, path, flags) => cmdIngestLocal(m, path, flags, {
        withSourceIngestLock: async (_options, run) => run({ assertOwned() {} }),
        ingestLib: async () => ({ walk: () => { walks++; return { files: [], skipped: [], complete: false }; } }),
        resolveAdminKey: () => { throw new Error("unexpected credential lookup"); },
        postSourceReceipt: () => { throw new Error("unexpected write"); },
      }) } }),
    writeFailureLog: record => appendDailySourceFailure(identity, record, { home: f.root }),
  }), { home: f.root, now });
  assert.equal(result.status, "failed");
  assert.equal(walks, 1, "the shut folder reached the walker and the missing one did not");
  const status = dailyObservationStatus(plan, { enabled: true, plan_matches_registered_definition: true },
    { known: true, running: false }, true, { home: f.root, now, localTimezone: "UTC" });
  const shown = [];
  renderDailyObservation(status, line => shown.push(line));
  for (const [source, reason] of [["letters", "there is no such folder on this computer"], ["scans", "the folder could not be read completely"]]) {
    assert.ok(shown.some(line => line.startsWith(`Daily attention: ${source}: ${reason}. `)), shown.join(" | "));
    assert.ok(lines.some(line => /fail/.test(line) && line.includes(`${source}: ${reason}`)), "the daily log says it too");
  }
  assert.doesNotMatch(JSON.stringify([result, status, shown, lines.filter(line => /fail/i.test(line))]), /private-marker/);
});

test("folder quiet proof covers the daily slot without claiming export-provider freshness", () => {
  const row = { kind: "upload", status: "ready", state: "ok", latest_run: quiet };
  assert.equal(providerNoChangeCheckAt("upload", quiet), NOW);
  assert.equal(dailySlotCovered("sample-folder", row, Date.parse(NOW), Date.parse(NOW)), true);
  assert.equal(providerNoChangeCheckAt("unknown", quiet), null);
  assert.equal(providerNoChangeCheckAt("calendar", quiet), null, "calendar still needs its saved provider boundary");
});

test("a provider invocation cannot borrow a completed folder check", async () => {
  let runs = 0, reads = 0;
  const result = await runDailyRefresh({
    plan: { enabled: true, ready: true, identity: { id: "v1-0123456789abcdef" }, max_runtime_minutes: 45, sources: [{
      key: "calendar", run_key: "calendar", source_names: ["calendar"],
      class: "machine-pull", owner: "daily-task", status: "ready" }] },
    now: () => new Date(NOW), acquireLock: () => ({ assertOwned() {}, release() {} }),
    runSource: async () => { runs++; return { status: "complete" }; },
    readFreshness: async () => ({ calendar: { kind: "upload", last_successful_run_at: BEFORE,
      latest_run: ++reads === 1 ? { finished_at: BEFORE } : quiet } }),
  });
  assert.equal(runs, 1);
  assert.equal(reads, 2, "the foreign receipt reached the actual daily proof decision");
  assert.equal(result.status, "failed");
  assert.equal(result.sources[0].check_verified, false);
});
