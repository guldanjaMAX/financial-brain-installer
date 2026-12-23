import { isolatedLifecycleOptions } from "./fixtures/isolated-update-schedulers.mjs";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { installLifecycleLockTripwire } from "./fixtures/lifecycle-lock-tripwire.mjs";
import { buildConfiguredDailyPlan, cmdIngestCalendar, cmdIngestProvider, cmdLoad, cmdSources, cmdDaily, dailyFreshnessRows, splitStatements } from "../brain.mjs";
import { runDailyRefresh, runDailyRefreshCli } from "../operations/daily-refresh-run.mjs";
import worker from "../worker/src/index.js";
import { sourceInventory } from "../worker/src/lib/store-d1.js";
import { runZoomDeliveryMaintenance } from "../worker/src/lib/zoom.js";
import { persistZoomDelivery, claimZoomDeliveries, finishZoomDelivery } from "../worker/src/lib/zoom-deliveries.js";
import { providerNoChangeCheckAt, providerWithheldCheckAt, providerWithheldReason } from "../worker/src/lib/source-receipt.js";

import { syncMicrosoftGraph } from "../connectors/microsoft-graph.mjs";

const BEFORE = "2026-10-08T12:00:00.000Z";
const NOW = "2026-10-10T12:00:00.000Z";
const ORIGIN = "https://brain.example.invalid";
globalThis.fetch = async () => { throw new Error("unmocked request refused"); };

function fixture(t, { throughMigration = Infinity } = {}) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(NOW) });
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "daily-evidence-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const guard = installLifecycleLockTripwire(root);
  t.after(() => { guard.restore(); assert.equal(guard.blocked, 0, "lifecycle writes stayed in the fixture"); });
  const keyPath = join(root, ".brain-admin-key");
  writeFileSync(keyPath, "synthetic-owner-proof", { mode: 0o600 });
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  for (const name of readdirSync(new URL("../migrations/d1/", import.meta.url))
    .filter(n => n.endsWith(".sql") && Number(n.slice(0, 4)) <= throughMigration).sort()) {
    for (const statement of splitStatements(readFileSync(new URL(`../migrations/d1/${name}`, import.meta.url), "utf8"))) db.exec(statement);
  }
  db.exec("INSERT INTO install_state (id,client_slug,product_version,installed_at) VALUES (1,'owner','0.0.0-test','2026-01-01')");
  db.exec("UPDATE zoom_reconciliation SET window_from='2026-09-10', updated_at_ms=0");
  const seen = { reads: 0, writes: 0, receipts: 0, provider: 0, plans: 0, runs: 0, token: 0, sql: [], runChanges: [] };
  const env = { STORAGE: "d1", ADMIN_KEY: readFileSync(keyPath, "utf8"), SESSION_SIGNING_KEY: randomBytes(32).toString("hex"), DB: {
    prepare(sql) {
      seen.sql.push(sql);
      const shape = (args = []) => ({
        bind: (...values) => shape(values),
        all: async () => { seen.reads++; return { results: db.prepare(sql).all(...args) }; },
        first: async () => { seen.reads++; return db.prepare(sql).get(...args) ?? null; },
        run: async () => {
          seen.writes++;
          // D1 includes trigger writes in meta.changes. SQLite's run().changes
          // excludes them and would hide a committed lease reported as lost.
          const before = db.prepare("SELECT total_changes() AS count").get().count;
          const meta = db.prepare(sql).run(...args);
          const changes = db.prepare("SELECT total_changes() AS count").get().count - before;
          seen.runChanges.push({ sql, changes });
          return { meta: { ...meta, changes } };
        },
      });
      return shape();
    },
    batch: async statements => Promise.all(statements.map(s => s.run())),
  } };
  const call = request => worker.fetch(request, env, { waitUntil() {} });
  const postReceipt = async body => {
    seen.receipts++;
    const response = await call(new Request(`${ORIGIN}/api/admin/brain/source-receipt`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-Admin-Key": env.ADMIN_KEY }, body: JSON.stringify(body),
    }));
    assert.equal(response.status, 200, "the real Worker receipt route accepted the synthetic run");
    return response.json();
  };
  return { root, keyPath, db, env, seen, call, postReceipt };
}

async function dailyCase(t, { mutate = x => x, inventoryMutation = x => x, runMutation = x => x,
  priorAt = BEFORE, skip = false, emptyPlan = false, providerFailure = false,
  providerPages = [{ items: [], nextSyncToken: "synthetic-next" }], calendarState = {} } = {}) {
  const f = fixture(t);
  const m = { client: { slug: "owner", timezone: "UTC" }, brain: { domain: "brain.example.invalid" },
    corpora: { calendar: { enabled: true }, upload: { enabled: false } }, operations: { daily_refresh: { enabled: true, timezone: "UTC" } },
    calendar: { calendars: ["primary"], maxRetries: 0 } };
  const manifestPath = join(f.root, "brain.manifest.json");
  writeFileSync(manifestPath, JSON.stringify(m));
  await f.postReceipt({ source: "calendar", kind: "calendar", status: "ready", run_id: "prior", lane: "manual",
    started_at: priorAt, completed_at: priorAt, walk_complete: true, files_seen: 1,
    docs_added: 1, docs_updated: 0, docs_unchanged: 0, docs_refused: 0, docs_failed: 0 });
  const commands = { ingestCalendar: (manifest, path, flags) => cmdIngestCalendar(manifest, path, flags, {
    withSourceIngestLock: async (_options, run) => run({ assertOwned() {} }),
    resolveBaseUrl: async () => ORIGIN,
    resolveAdminKey: () => readFileSync(f.keyPath, "utf8"),
    getAccessToken: async () => "synthetic-provider-proof",
    fetchImpl: async url => {
      assert.equal(new URL(url).hostname, "www.googleapis.com");
      if (calendarState.primary?.sync_token) assert.equal(new URL(url).searchParams.get("syncToken"), calendarState.primary.sync_token);
      f.seen.provider++;
      assert.ok(providerFailure || providerPages.length > 0, "provider fixture pages cannot silently repeat");
      return Response.json(providerFailure ? { error: { message: "fixture failure" } } : providerPages.shift(),
        { status: providerFailure ? 403 : 200 });
    },
    loadCalendarState: () => calendarState, saveCalendarState() {},
    saveCalendarCheckpoint: () => assert.fail("empty calendar cannot checkpoint a document"),
    postSourceReceipt: async (_base, _key, row) => f.postReceipt(mutate(row)),
  }) };
  const probes = { calendar: async () => ({ connected: true }) };
  const buildPlan = async (...args) => {
    f.seen.plans++;
    const plan = await buildConfiguredDailyPlan(...args);
    assert.equal(plan.sources.filter(s => s.status === "ready").length, 1, "the real planner reached the selected provider");
    return emptyPlan ? { ...plan, sources: [] } : plan;
  };
  const brainModule = {
    cmdSources: async (path, options) => {
      const result = await cmdSources(path, { ...options, resolveAdminKey: () => readFileSync(f.keyPath, "utf8"),
        fetchImpl: (_url, init) => f.call(new Request(`${ORIGIN}/api/admin/brain/sources`, init)) });
      return f.seen.runs ? inventoryMutation(result) : result;
    },
    cmdLoad: async (path, options) => {
      f.seen.runs++;
      if (skip) return { status: "skipped" };
      return runMutation(await cmdLoad(path, { ...options, commands, probes, log() {},
        lifecycleLockOptions: isolatedLifecycleOptions(f.root) }));
    },
  };
  // Keep synthetic fixture values and connector chatter out of test output.
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  const result = await runDailyRefreshCli(manifestPath, {
    brainModule, buildPlan, planOptions: { commands, probes }, existingSchedulerOwners: [],
    principal: "uid:fixture", platform: "darwin", localTimezone: "UTC", home: f.root,
    acquireLock: () => ({ assertOwned() {}, release() {} }), readUpdateTransaction: () => null,
    writeReceipt() {}, appendObservation() {}, silent: true,
  });
  const inventory = await sourceInventory(f.env, { now: Date.parse(NOW) });
  return { ...f, result, inventory, manifestPath, readSources: options => brainModule.cmdSources(manifestPath, options) };
}

for (const [name, page] of [
  ["missing page shape", {}], ["missing events", { nextSyncToken: "synthetic-next" }],
  ["malformed events", { items: {}, nextSyncToken: "synthetic-next" }],
  ["string events", { items: "", nextSyncToken: "synthetic-next" }],
  ["missing terminal token", { items: [] }],
  ["malformed terminal token", { items: [], nextSyncToken: {} }],
  ["empty terminal token", { items: [], nextSyncToken: "" }],
  ["malformed page token", { items: [], nextPageToken: 1, nextSyncToken: "synthetic-next" }],
  ["conflicting tokens", { items: [], nextPageToken: "synthetic-page", nextSyncToken: "synthetic-next" }],
]) {
  test(`Calendar completion evidence refuses ${name}`, async t => {
    const f = await dailyCase(t, { providerPages: [page] });
    assert.equal(f.seen.provider, 1);
    assert.equal(f.seen.runs, 1);
    assert.equal(f.seen.receipts, 3, "the terminal decision reached the durable receipt route");
    assert.equal(f.result.status, "failed");
    assert.equal(f.result.sources[0].check_verified, false);
    assert.equal(f.inventory.rows[0].receipt.last_ingest_receipt_at, BEFORE);
    if (name === "empty terminal token") {
      assert.equal(f.inventory.rows[0].receipt.status, "error", "an explicit invalid token is a malformed page");
    }
  });
}

test("Calendar quiet incremental completion has its own durable proof without full history", async t => {
  const f = await dailyCase(t, { calendarState: { primary: { sync_token: "synthetic-prior" } } });
  assert.equal(f.seen.provider, 1);
  assert.equal(f.seen.receipts, 3);
  assert.equal(f.result.status, "complete");
  assert.equal(f.inventory.rows[0].receipt.latest_run.provider_check_complete, true);
  assert.equal(f.inventory.rows[0].receipt.complete_history_through, null);
  assert.equal(f.inventory.rows[0].receipt.last_ingest_receipt_at, NOW, "a certified check advances source freshness");
  assert.equal(f.inventory.rows[0].receipt.last_successful_run_at, BEFORE, "quiet checks preserve accepted-work history");
});

test("Calendar legacy walk completion cannot stand in for terminal provider proof", async t => {
  const f = await dailyCase(t, { mutate: ({ provider_check_complete, ...row }) => row });
  assert.equal(f.seen.provider, 1);
  assert.equal(f.seen.receipts, 3);
  assert.equal(f.result.status, "failed");
  assert.equal(f.result.sources[0].check_verified, false);
});

test("a later legacy failure stays visible after a quiet Calendar check", async t => {
  const f = await dailyCase(t);
  const project = rows => dailyFreshnessRows({ sources: [{ key: "calendar" }] }, { sources: rows, as_of: NOW })[0];
  assert.equal(project(f.inventory.rows).current_state, "checked", "quiet green control");
  await f.postReceipt({ source: "calendar", kind: "calendar", status: "error",
    completed_at: "2026-10-10T12:00:01.000Z" });
  const inventory = await sourceInventory(f.env, { now: Date.parse(NOW) + 1000 });
  assert.equal(f.seen.receipts, 4);
  assert.equal(inventory.rows[0].receipt.status, "error");
  assert.equal(inventory.rows[0].freshness.state, "broken");
  assert.equal(inventory.rows[0].receipt.latest_run.outcome, "empty");
  const lines = [];
  t.mock.method(console, "log", line => lines.push(String(line)));
  await f.readSources({ flags: {} });
  assert.match(lines.join("\n"), /^  calendar \(calendar\)$/m);
  assert.doesNotMatch(lines.join("\n"), /\b(?:broken|error)\b/i);
  lines.length = 0;
  await f.readSources({ flags: { diagnostics: true } });
  assert.match(lines.join("\n"), /calendar\s+calendar[^\n]+refresh failed/);
  assert.equal(project(inventory.rows).current_state, "broken");
  assert.equal(project(inventory.rows).last_check_at, NOW, "retain separate earlier check evidence");
});

for (const throughMigration of [53, Infinity]) {
  const schema = throughMigration === 53 ? "legacy green control" : "current migrations";
  test(`D1 trigger-inclusive delivery claim succeeds with ${schema}`, async t => {
    const f = fixture(t, { throughMigration });
    const nowMs = Date.parse(NOW);
    await persistZoomDelivery(f.env, { uuid: "synthetic-claim", eventType: "recording.completed", receivedAtMs: nowMs });
    const claimed = await claimZoomDeliveries(f.env, { nowMs, ownerToken: "synthetic-lease" });
    const writes = f.seen.runChanges.filter(row => /UPDATE zoom_deliveries/.test(row.sql));
    assert.equal(writes.length, 1, "one candidate reached the conditional claim update");
    assert.equal(f.db.prepare("SELECT status FROM zoom_deliveries").get().status, "processing", "claim committed");
    assert.equal(claimed.length, 1, "a committed lease must not be silently skipped");
    assert.equal(writes[0].changes, 1, "claim changes must remain exact under D1 semantics");
  });

  test(`D1 trigger-inclusive delivery outcome succeeds with ${schema}`, async t => {
    const f = fixture(t, { throughMigration });
    const nowMs = Date.parse(NOW);
    await persistZoomDelivery(f.env, { uuid: "synthetic-outcome", eventType: "recording.completed", receivedAtMs: nowMs });
    // Seed the lease so a broken claim cannot prevent reaching the outcome CAS.
    f.db.prepare("UPDATE zoom_deliveries SET status='processing',lease_owner='synthetic-lease',lease_expires_at_ms=?")
      .run(nowMs + 1000);
    let outcomeError;
    try {
      await finishZoomDelivery(f.env, { recording_uuid: "synthetic-outcome", ownerToken: "synthetic-lease" },
        { outcome: { kind: "completed" }, nowMs });
    } catch (error) { outcomeError = error; }
    const writes = f.seen.runChanges.filter(row => /UPDATE zoom_deliveries/.test(row.sql));
    assert.equal(writes.length, 1, "the leased delivery reached the conditional outcome update");
    assert.equal(f.db.prepare("SELECT status FROM zoom_deliveries").get().status, "completed", "outcome committed");
    assert.equal(outcomeError, undefined, "a committed outcome must not report a lost lease");
    assert.equal(writes[0].changes, 1, "outcome changes must remain exact under D1 semantics");
  });
}

test("Zoom inventory groups retained deliveries through the covering status index", async t => {
  const f = await zoomCase(t, { pages: [{ meetings: [] }] });
  assert.equal(f.seen.provider, 1);
  assert.equal(f.row.receipt.zoom.state, "checked", "quiet green control");
  f.db.exec(`WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<2000)
    INSERT INTO zoom_deliveries
      (recording_uuid,event_type,received_at_ms,status,next_attempt_at_ms,created_at_ms,updated_at_ms,completed_at_ms)
    SELECT 'synthetic-'||n,'recording.completed',0,'completed',0,0,0,0 FROM ids`);
  f.seen.sql.length = 0;
  const inventory = await sourceInventory(f.env, { now: Date.parse(NOW) });
  assert.equal(inventory.rows[0].receipt.zoom.deliveries.completed, 2000);
  const queries = f.seen.sql.filter(sql => /zoom_deliver/.test(sql));
  assert.ok(queries.length > 0, "the inventory reached delivery evidence");
  for (const sql of queries) {
    const plan = f.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(row => row.detail).join("\n");
    assert.match(plan, /SCAN zoom_deliveries USING COVERING INDEX zoom_deliveries_status/);
    assert.doesNotMatch(plan, /TEMP B-TREE/);
  }
});

test("Zoom source failures take precedence over reconciliation in daily and source text", async t => {
  const f = await zoomCase(t, { pages: [{ meetings: [] }] });
  assert.equal(f.row.receipt.zoom.state, "checked");
  await f.postReceipt({ source: "zoom", kind: "zoom", status: "error", completed_at: NOW });
  const inventory = await sourceInventory(f.env, { now: Date.parse(NOW) });
  const row = inventory.rows[0];
  assert.equal(f.seen.receipts, 1);
  assert.equal(row.freshness.state, "broken");
  assert.equal(row.receipt.zoom.state, "checked", "separate reconciliation evidence remains available");
  const [daily] = dailyFreshnessRows({ sources: [{ key: "zoom", class: "push" }] }, { sources: [row], as_of: NOW });
  assert.equal(daily.current_state, "broken");
  assert.equal(daily.last_check_at, NOW);
  const manifestPath = join(f.root, "brain.manifest.json");
  writeFileSync(manifestPath, JSON.stringify({ brain: { domain: "brain.example.invalid" } }));
  const lines = [];
  t.mock.method(console, "log", line => lines.push(String(line)));
  const readSources = flags => cmdSources(manifestPath, { flags, resolveAdminKey: () => readFileSync(f.keyPath, "utf8"),
    fetchImpl: (_url, init) => f.call(new Request(`${ORIGIN}/api/admin/brain/sources`, init)) });
  await readSources({});
  assert.match(lines.join("\n"), /^  zoom \(zoom\)$/m);
  assert.doesNotMatch(lines.join("\n"), /\b(?:broken|error)\b/i);
  lines.length = 0;
  await readSources({ diagnostics: true });
  assert.match(lines.join("\n"), /zoom\s+zoom[^\n]+refresh failed/);
});

test("Zoom delivery totals follow real claims, duplicates, retries, failures, rollback and deletion", async t => {
  const f = await zoomCase(t, { pages: [{ meetings: [] }] });
  const nowMs = Date.parse(NOW);
  const checkCounts = async expected => {
    const inventory = await sourceInventory(f.env, { now: nowMs });
    const deliveries = inventory.rows[0].receipt.zoom.deliveries;
    assert.equal(inventory.rows[0].receipt.zoom.counts_available, true);
    for (const [status, count] of Object.entries(deliveries)) assert.equal(count, expected[status] || 0, status);
  };
  await checkCounts({});
  for (const status of ["completed", "refused", "unavailable", "retryable"]) {
    const delivery = { uuid: `synthetic-${status}`, eventType: "recording.completed", receivedAtMs: nowMs };
    await persistZoomDelivery(f.env, delivery);
    await persistZoomDelivery(f.env, delivery);
    const claimed = await claimZoomDeliveries(f.env, { nowMs, ownerToken: "synthetic-lease" });
    assert.equal(claimed.length, 1, "duplicate webhook creates exactly one claim");
    await finishZoomDelivery(f.env, claimed[0], { outcome: { kind: status }, nowMs, retryDelayMs: 1000 });
  }
  await checkCounts({ completed: 1, refused: 1, unavailable: 1, retryable: 1 });
  f.db.exec("BEGIN");
  await persistZoomDelivery(f.env, { uuid: "synthetic-rollback", eventType: "recording.completed", receivedAtMs: nowMs });
  await checkCounts({ completed: 1, refused: 1, unavailable: 1, retryable: 1, pending: 1 });
  f.db.exec("ROLLBACK");
  await checkCounts({ completed: 1, refused: 1, unavailable: 1, retryable: 1 });
  const claimed = await claimZoomDeliveries(f.env, { nowMs: nowMs + 1000, ownerToken: "synthetic-next-lease" });
  assert.equal(claimed.length, 1);
  await checkCounts({ completed: 1, refused: 1, unavailable: 1, processing: 1 });
  const writes = f.seen.writes;
  await assert.rejects(finishZoomDelivery(f.env, { ...claimed[0], ownerToken: "synthetic-wrong-lease" },
    { outcome: { kind: "completed" }, nowMs }), /lease was lost/);
  assert.equal(f.seen.writes, writes + 1, "the refused lease reached its conditional update");
  await checkCounts({ completed: 1, refused: 1, unavailable: 1, processing: 1 });
  await finishZoomDelivery(f.env, claimed[0], { outcome: { kind: "completed" }, nowMs });
  await checkCounts({ completed: 2, refused: 1, unavailable: 1 });
  f.db.exec("DELETE FROM zoom_deliveries WHERE status='completed'");
  await checkCounts({ refused: 1, unavailable: 1 });
});

test("daily evidence migration indexes retained debt and legacy readers cannot fabricate new proof", async t => {
  const f = fixture(t, { throughMigration: 53 });
  f.db.exec("INSERT INTO sources (name,kind,status,created_at) VALUES ('zoom','zoom','ready','2026-01-01')");
  Object.assign(f.env, { ZOOM_ACCOUNT_ID: "synthetic-account", ZOOM_CLIENT_ID: "synthetic-client",
    ZOOM_CLIENT_SECRET: "synthetic-secret", ZOOM_WEBHOOK_SECRET_TOKEN: "synthetic-webhook" });
  await persistZoomDelivery(f.env, { uuid: "synthetic-existing", eventType: "recording.completed", receivedAtMs: Date.parse(NOW) });
  const legacy = await sourceInventory(f.env, { now: Date.parse(NOW) });
  assert.equal(legacy.rows[0].receipt.zoom.state, "unknown");
  assert.equal(legacy.rows[0].receipt.zoom.counts_available, false);
  assert.equal(legacy.rows[0].receipt.zoom.deliveries.pending, null);
  assert.ok(f.seen.sql.some(sql => /0 AS provider_check_complete/.test(sql)), "legacy column fallback reached");
  assert.ok(f.seen.sql.some(sql => /INDEXED BY zoom_deliveries_status/.test(sql)), "legacy index lookup reached");
  const migration = readFileSync(new URL("../migrations/d1/0054_daily_evidence.sql", import.meta.url), "utf8");
  for (const statement of splitStatements(migration)) f.db.exec(statement);
  const upgraded = await sourceInventory(f.env, { now: Date.parse(NOW) });
  assert.equal(upgraded.rows[0].receipt.zoom.deliveries.pending, 1);
  assert.equal(upgraded.rows[0].receipt.zoom.counts_available, true);
  assert.equal(upgraded.rows[0].receipt.zoom.state, "pending");
  // The migration runner skips an already present column on an interrupted
  // retry. Every following statement must remain safe to replay as it does.
  for (const statement of splitStatements(migration).slice(1)) f.db.exec(statement);
  const replayed = await sourceInventory(f.env, { now: Date.parse(NOW) });
  assert.deepEqual(replayed.rows[0].receipt.zoom, upgraded.rows[0].receipt.zoom);
});

test("non-Zoom inventory never requests Zoom totals", async t => {
  const f = await dailyCase(t);
  assert.equal(f.result.status, "complete");
  f.seen.sql.length = 0;
  const inventory = await sourceInventory(f.env, { now: Date.parse(NOW) });
  assert.equal(inventory.rows.length, 1, "nonempty inventory green control");
  assert.ok(f.seen.sql.length > 0);
  assert.equal(f.seen.sql.some(sql => /zoom_deliver/.test(sql)), false);
});

test("Zoom migration captures deliveries arriving between independently committed statements", async t => {
  const f = fixture(t, { throughMigration: 53 });
  f.db.exec("INSERT INTO sources (name,kind,status,created_at) VALUES ('zoom','zoom','ready','2026-01-01')");
  const statements = splitStatements(readFileSync(new URL("../migrations/d1/0054_daily_evidence.sql", import.meta.url), "utf8"));
  let arrivals = 0;
  for (const statement of statements) {
    f.db.exec(statement);
    arrivals++;
    await persistZoomDelivery(f.env, { uuid: `synthetic-arrival-${arrivals}`, eventType: "recording.completed", receivedAtMs: Date.parse(NOW) });
  }
  assert.ok(arrivals > 1, "every migration boundary received a real delivery write");
  const inventory = await sourceInventory(f.env, { now: Date.parse(NOW) });
  assert.equal(inventory.rows[0].receipt.zoom.deliveries.pending, arrivals);
});

test("Zoom incomplete migration reports unknown totals until the index exists", async t => {
  const f = fixture(t, { throughMigration: 53 });
  f.db.exec("INSERT INTO sources (name,kind,status,created_at) VALUES ('zoom','zoom','ready','2026-01-01')");
  const statements = splitStatements(readFileSync(new URL("../migrations/d1/0054_daily_evidence.sql", import.meta.url), "utf8"));
  for (const statement of statements.slice(0, -1)) f.db.exec(statement);
  const inventory = await sourceInventory(f.env, { now: Date.parse(NOW) });
  assert.equal(inventory.rows.length, 1);
  assert.ok(f.seen.sql.some(sql => /INDEXED BY zoom_deliveries_status/.test(sql)), "index decision reached");
  assert.equal(inventory.rows[0].receipt.zoom.counts_available, false);
  f.db.exec(statements.at(-1));
  const complete = await sourceInventory(f.env, { now: Date.parse(NOW) });
  assert.equal(complete.rows[0].receipt.zoom.counts_available, true, "completed migration green control");
});

test("daily evidence migration adds no delivery triggers or counter table", t => {
  const f = fixture(t);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM pragma_table_info('sync_runs') WHERE name='provider_check_complete'")
    .get().count, 1, "current migration reached and added its provider proof column");
  assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM sqlite_schema WHERE type='index' AND name='zoom_deliveries_status'")
    .get().count, 1, "covering index green control");
  assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM sqlite_schema WHERE type='trigger' AND tbl_name='zoom_deliveries'")
    .get().count, 0, "all applied migrations must preserve exact delivery write receipts");
  assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM sqlite_schema WHERE name='zoom_delivery_counts'")
    .get().count, 0);
});

test("Zoom malformed count evidence stays unknown after the aggregate is reached", async t => {
  const f = await zoomCase(t, { pages: [{ meetings: [] }] });
  assert.equal(f.row.receipt.zoom.counts_available, true, "valid empty aggregate green control");
  const prepare = f.env.DB.prepare.bind(f.env.DB);
  let aggregates = 0;
  f.env.DB.prepare = sql => {
    const statement = prepare(sql);
    if (/INDEXED BY zoom_deliveries_status/.test(sql)) {
      const all = statement.all;
      statement.all = async () => {
        await all();
        aggregates++;
        return { results: [{ status: "pending", count: -1 }] };
      };
    }
    return statement;
  };
  const inventory = await sourceInventory(f.env, { now: Date.parse(NOW) });
  assert.equal(aggregates, 1);
  assert.equal(inventory.rows[0].receipt.zoom.counts_available, false);
  assert.equal(inventory.rows[0].receipt.zoom.deliveries.pending, null);
  assert.equal(inventory.rows[0].receipt.zoom.state, "unknown");
});

test("Zoom aggregate storage failures propagate after the indexed decision is reached", async t => {
  const f = await zoomCase(t, { pages: [{ meetings: [] }] });
  assert.equal(f.row.receipt.zoom.state, "checked", "indexed quiet green control");
  const prepare = f.env.DB.prepare.bind(f.env.DB);
  let aggregates = 0;
  f.env.DB.prepare = sql => {
    const statement = prepare(sql);
    if (/INDEXED BY zoom_deliveries_status/.test(sql)) {
      const all = statement.all;
      statement.all = async () => {
        await all();
        aggregates++;
        throw new Error("synthetic storage read failure");
      };
    }
    return statement;
  };
  const outcome = await sourceInventory(f.env, { now: Date.parse(NOW) })
    .then(() => null, error => error);
  assert.equal(aggregates, 1);
  assert.match(outcome?.message || "", /synthetic storage read failure/);
});

for (const [name, options] of [
  ["static upload", { inventoryMutation: body => ({ ...body, sources: body.sources.map(row => ({ ...row, kind: "upload" })) }) }],
  ["borrowed ingest", { inventoryMutation: body => ({ ...body, sources: body.sources.map(row => ({ ...row,
    receipt: { ...row.receipt, last_successful_run_at: NOW } })) }) }],
  ["failed invocation", { runMutation: result => ({ ...result, status: "failed" }) }],
  ["skipped selected leg", { runMutation: result => ({ ...result,
    entries: result.entries.map(entry => ({ ...entry, status: "skipped" })) }) }],
  ["missing selected leg", { runMutation: result => ({ ...result, entries: [] }) }],
  ["unreached invocation", { runMutation: result => ({ ...result, loaded: 0 }) }],
  ["replayed check time", { priorAt: NOW }],
]) {
  test(`daily rejects ${name} at the evidence boundary`, async t => {
    const f = await dailyCase(t, options);
    assert.equal(f.seen.provider, 1);
    assert.equal(f.seen.receipts, 3);
    assert.equal(f.result.status, "failed");
    assert.equal(f.result.sources[0].check_verified, false);
  });
}

test("provider check validator requires every terminal field independently", () => {
  const run = { outcome: "empty", walk_complete: true, provider_check_complete: true, metrics_version: 1,
    files_seen: 0, docs_added: 0, docs_updated: 0, docs_unchanged: 0, docs_refused: 0, docs_failed: 0,
    started_at: NOW, finished_at: NOW };
  let decisions = 0;
  for (const kind of ["drive", "gmail", "imap", "calendar"]) {
    decisions++;
    assert.equal(providerNoChangeCheckAt(kind, run), NOW);
  }
  for (const [field, value] of [["outcome", "failed"], ["walk_complete", false], ["metrics_version", 0],
    ...["files_seen", "docs_added", "docs_updated", "docs_unchanged", "docs_refused", "docs_failed"].map(field => [field, 1]),
    ["started_at", null], ["finished_at", null], ["finished_at", BEFORE]]) {
    decisions++;
    assert.equal(providerNoChangeCheckAt("calendar", { ...run, [field]: value }), null, field);
  }
  assert.equal(providerNoChangeCheckAt("upload", run), NOW, "a completed empty local folder is a checked source");
  assert.equal(decisions, 16, "all validator decisions and green provider controls ran");
});

test("daily quiet control reaches Calendar enumeration, Worker receipt and CLI inventory without inventing ingest", async t => {
  const f = await dailyCase(t);
  assert.equal(f.seen.plans, 1);
  assert.equal(f.seen.runs, 1);
  assert.equal(f.seen.provider, 1, "real provider pagination terminated on its completion token");
  assert.equal(f.seen.receipts, 3, "prior, started and terminal receipts reached the Worker");
  assert.ok(f.seen.writes > 0);
  assert.equal(f.result.status, "complete");
  const receipt = f.result.sources[0];
  assert.equal(receipt.check_verified, true);
  assert.equal(receipt.no_change, true);
  assert.equal(receipt.last_check_at_after, NOW);
  assert.equal(receipt.freshness_advanced, false);
  assert.equal(receipt.last_successful_run_at_after, BEFORE);
  assert.equal(f.inventory.rows[0].receipt.last_check_at, NOW);
  assert.equal(f.inventory.rows[0].receipt.last_ingest_receipt_at, NOW, "a certified check advances source freshness");
  assert.equal(f.inventory.rows[0].receipt.last_successful_run_at, BEFORE, "quiet checks preserve accepted-work history");
  assert.equal(f.inventory.rows[0].receipt.complete_history_through, null);
  const [status] = dailyFreshnessRows({ sources: [{ key: "calendar" }] }, { sources: f.inventory.rows, as_of: NOW });
  assert.equal(status.current_state, "checked");
  assert.equal(status.last_check_at, NOW);
  assert.equal(status.last_run_outcome, "no_change");
  const lines = [];
  t.mock.method(console, "log", line => lines.push(String(line)));
  await f.readSources({ flags: { diagnostics: true } });
  assert.match(lines.join("\n"), /checked \(no changes\)/);
  assert.match(lines.join("\n"), /last ingest 2026-10-08T12:00:00.000Z/);
});

for (const [name, mutate] of [
  ["unfinished walk", row => ({ ...row, walk_complete: false })],
  ["unmeasured outcomes", ({ docs_failed, ...row }) => row],
  ["refused document", row => ({ ...row, docs_refused: 1 })],
  ["failed document", row => ({ ...row, docs_failed: 1 })],
  ["unaccounted seen item", row => ({ ...row, files_seen: 1 })],
  ["stale completion", row => ({ ...row, started_at: BEFORE, completed_at: BEFORE })],
  ["pre-invocation start", row => ({ ...row, started_at: BEFORE })],
  ["future completion", row => ({ ...row, completed_at: "2026-10-11T12:00:00.000Z" })],
  ["inverted times", row => ({ ...row, started_at: "2026-10-11T12:00:00.000Z" })],
]) {
  test(`daily refuses ${name} after provider and receipt decisions`, async t => {
    const f = await dailyCase(t, { mutate });
    assert.equal(f.seen.provider, 1);
    assert.equal(f.seen.receipts, 3);
    assert.equal(f.seen.runs, 1);
    assert.equal(f.result.status, "failed");
    assert.notEqual(f.result.sources[0].check_verified, true);
  });
}

for (const [name, options] of [["skipped invocation", { skip: true }], ["empty plan", { emptyPlan: true }],
  ["provider failure", { providerFailure: true }]]) {
  test(`daily refuses ${name} without borrowing prior success`, async t => {
    const f = await dailyCase(t, options);
    assert.equal(f.seen.plans, 1, "selected source was constructed before the negative arm");
    assert.equal(f.seen.runs, options.emptyPlan ? 0 : 1);
    assert.equal(f.seen.provider, options.providerFailure ? 1 : 0);
    assert.equal(f.result.status, "failed");
  });
}

async function zoomCase(t, { credentials = true, pages = [{}], debt = false } = {}) {
  const f = fixture(t);
  f.db.exec("INSERT INTO sources (name,kind,status,created_at) VALUES ('zoom','zoom','ready','2026-01-01')");
  if (credentials) Object.assign(f.env, { ZOOM_ACCOUNT_ID: "synthetic-account", ZOOM_CLIENT_ID: "synthetic-client",
    ZOOM_CLIENT_SECRET: "synthetic-secret", ZOOM_WEBHOOK_SECRET_TOKEN: "synthetic-webhook" });
  if (debt) await persistZoomDelivery(f.env, { uuid: "synthetic-recording", eventType: "recording.completed", receivedAtMs: Date.parse(NOW) + 1000 });
  const result = await runZoomDeliveryMaintenance(f.env, { now: () => Date.parse(NOW), maxPages: 1,
    fetchImpl: async url => {
      if (new URL(url).pathname === "/oauth/token") { f.seen.token++; return Response.json({ access_token: "synthetic-access" }); }
      assert.equal(new URL(url).pathname, "/v2/users/me/recordings");
      f.seen.provider++;
      return Response.json(pages.shift());
    },
  });
  const beforeReads = f.seen.reads;
  const beforeWrites = f.seen.writes;
  const response = await f.call(new Request(`${ORIGIN}/api/admin/brain/sources`, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Admin-Key": f.env.ADMIN_KEY }, body: "{}",
  }));
  assert.equal(response.status, 200);
  const inventory = await response.json();
  assert.ok(f.seen.reads > beforeReads, "source status read the durable state");
  assert.equal(f.seen.writes, beforeWrites, "status does not write or advance evidence");
  assert.equal(inventory.sources.length, 1);
  return { ...f, result, row: inventory.sources[0] };
}

test("Zoom quiet reconciliation is visible without ingest or complete history", async t => {
  const f = await zoomCase(t, { pages: [{ meetings: [], next_page_token: "" }] });
  assert.equal(f.seen.provider, 1);
  assert.equal(f.seen.token, 1);
  assert.equal(f.result.reconciliation.completeWindow, true);
  assert.equal(f.row.receipt.zoom.state, "checked");
  assert.equal(f.row.receipt.zoom.last_check_at, NOW);
  assert.equal(f.row.receipt.zoom.history.state, "unproven");
  assert.equal(f.row.receipt.last_ingest_receipt_at, null);
  assert.equal(f.row.receipt.complete_history_through, null);
  assert.deepEqual(f.row.receipt.zoom.deliveries, { pending: 0, processing: 0, retryable: 0, completed: 0, refused: 0, unavailable: 0 });
  const [daily] = dailyFreshnessRows({ sources: [{ key: "zoom", class: "push" }] }, { sources: [f.row], as_of: NOW });
  assert.equal(daily.current_state, "checked");
  assert.equal(daily.last_check_at, NOW);
});

test("Zoom missing credentials differs from a quiet provider check", async t => {
  const f = await zoomCase(t, { credentials: false });
  assert.equal(f.result.skipped, "not_configured", "the real maintenance configuration decision was reached");
  assert.equal(f.seen.provider, 0);
  assert.equal(f.row.receipt.zoom.state, "not_configured");
  assert.equal(f.row.receipt.zoom.last_check_at, null);
  assert.equal(f.row.receipt.zoom.history.state, "unproven");
});

test("Zoom partial pages and durable delivery debt stay visible", async t => {
  const f = await zoomCase(t, { pages: [{ meetings: [], next_page_token: "private-cursor-fixture" }], debt: true });
  assert.equal(f.seen.provider, 1);
  assert.equal(f.result.reconciliation.completeWindow, false);
  assert.equal(f.row.receipt.zoom.state, "pending");
  assert.equal(f.row.receipt.zoom.pagination_pending, true);
  assert.equal(f.row.receipt.zoom.deliveries.pending, 1);
  assert.equal(f.row.receipt.zoom.last_check_at, null);
  assert.equal(f.row.receipt.zoom.history.state, "unproven");
  assert.doesNotMatch(JSON.stringify(f.row), /private-cursor-fixture|synthetic-recording|synthetic-secret/);
});

test("Zoom malformed provider page cannot fabricate a quiet completed check", async t => {
  const f = await zoomCase(t, { pages: [{}] });
  assert.equal(f.seen.provider, 1);
  assert.equal(f.result.reconciliation.outcome.kind, "retryable");
  assert.equal(f.row.receipt.zoom.state, "retryable");
  assert.equal(f.row.receipt.zoom.last_check_at, null);
});

test("Zoom finishing every rolling page still does not prove historical coverage", async t => {
  const f = await zoomCase(t, { pages: [{ meetings: [], next_page_token: "synthetic-next-page" }] });
  let pages = 0;
  const result = await runZoomDeliveryMaintenance(f.env, { now: () => Date.parse(NOW), fetchImpl: async url => {
    if (new URL(url).pathname === "/oauth/token") return Response.json({ access_token: "synthetic-access" });
    pages++;
    assert.equal(new URL(url).searchParams.get("next_page_token"), "synthetic-next-page");
    assert.equal(new URL(url).searchParams.get("from"), "2026-09-10", "the bounded pending window is retained");
    return Response.json({ meetings: [] });
  } });
  assert.equal(pages, 1);
  assert.equal(result.reconciliation.completeWindow, true);
  const inventory = await sourceInventory(f.env, { now: Date.parse(NOW) });
  const status = inventory.rows[0].receipt.zoom;
  assert.equal(status.state, "checked");
  assert.equal(status.history.state, "unproven");
  assert.equal(inventory.rows[0].receipt.complete_history_through, null);
});

test("Zoom checks expire and losing one credential cannot borrow a prior quiet check", async t => {
  const f = await zoomCase(t, { pages: [{ meetings: [] }] });
  assert.equal(f.seen.provider, 1);
  const stale = await sourceInventory(f.env, { now: Date.parse(NOW) + 86_400_001 });
  assert.equal(stale.rows[0].receipt.zoom.state, "stale");
  delete f.env.ZOOM_CLIENT_SECRET;
  const missing = await sourceInventory(f.env, { now: Date.parse(NOW) });
  assert.equal(missing.rows[0].receipt.zoom.state, "credentials_missing");
  assert.equal(missing.rows[0].receipt.zoom.last_check_at, NOW, "prior check remains dated historical evidence");
});

test("daily requires each source leg and keeps mixed ingest and checks distinct", async () => {
  const quiet = { kind: "calendar", last_successful_run_at: BEFORE, latest_run: {
    outcome: "empty", walk_complete: true, provider_check_complete: true, metrics_version: 1, started_at: NOW, finished_at: NOW,
    files_seen: 0, docs_added: 0, docs_updated: 0, docs_unchanged: 0, docs_refused: 0, docs_failed: 0,
  } };
  const work = { ...quiet, last_successful_run_at: NOW, latest_run: { ...quiet.latest_run, outcome: "completed", files_seen: 1, docs_added: 1 } };
  for (const [second, expected, noChange] of [[quiet, "complete", true], [work, "complete", false], [null, "failed", false]]) {
    let reads = 0;
    let runs = 0;
    const result = await runDailyRefresh({
      plan: { ready: true, enabled: true, manifest_path: "/fixture/brain.manifest.json", identity: { id: "fixture" },
        sources: [{ key: "provider", class: "machine-pull", owner: "daily-task", status: "ready", source_names: ["first", "second"] }] },
      acquireLock: () => ({ assertOwned() {}, release() {} }),
      runSource: async () => { runs++; return { status: "complete" }; },
      now: () => new Date(NOW),
      readFreshness: async () => ++reads === 1 ? {
        first: { last_successful_run_at: BEFORE }, second: { last_successful_run_at: BEFORE },
      } : { first: quiet, ...(second ? { second } : {}) },
    });
    assert.equal(reads, 2);
    assert.equal(runs, 1);
    assert.equal(result.status, expected);
    assert.equal(result.sources[0].no_change, noChange);
    assert.equal(result.sources[0].freshness_advanced, false);
  }
});

test("Zoom failure, lease, debt and invalid time states never borrow a quiet check", async t => {
  const f = await zoomCase(t, { pages: [{ meetings: [] }] });
  assert.equal(f.seen.provider, 1, "green quiet control completed before state mutations");
  const read = async () => {
    const reads = f.seen.reads;
    const inventory = await sourceInventory(f.env, { now: Date.parse(NOW) });
    assert.ok(f.seen.reads > reads);
    return inventory.rows[0].receipt.zoom;
  };
  for (const status of ["retryable", "unavailable", "refused"]) {
    f.db.prepare("UPDATE zoom_reconciliation SET status=?").run(status);
    assert.equal((await read()).state, status);
  }
  f.db.exec("UPDATE zoom_reconciliation SET status='processing',lease_owner='fixture',lease_expires_at_ms=9999999999999");
  assert.equal((await read()).state, "processing");
  f.db.exec("UPDATE zoom_reconciliation SET status='idle',lease_owner=NULL,lease_expires_at_ms=NULL");
  await persistZoomDelivery(f.env, { uuid: "synthetic-debt", eventType: "recording.completed", receivedAtMs: Date.parse(NOW) });
  for (const status of ["refused", "unavailable"]) {
    f.db.prepare("UPDATE zoom_deliveries SET status=?").run(status);
    const observed = await read();
    assert.equal(observed.state, "needs_attention");
    assert.equal(observed.deliveries[status], 1);
  }
  f.db.exec("DELETE FROM zoom_deliveries");
  f.db.prepare("UPDATE zoom_reconciliation SET completed_at_ms=?").run(Date.parse(NOW) + 1000);
  assert.equal((await read()).last_check_at, null);
  f.db.exec("DELETE FROM zoom_reconciliation");
  assert.equal((await read()).state, "unknown");
});

async function microsoftDailyCase(t, { workload = "mail", pages = null, saveFailure = false } = {}) {
  const f = fixture(t);
  const source = "mailbox";
  const statePath = join(f.root, "provider-state.json");
  let saves = 0;
  let syncError = null;
  const terminalReceipts = [];
  const m = { brain: { domain: "brain.example.invalid" }, corpora: { microsoft: {
    enabled: true, source, mail_folder_ids: workload === "calendar" ? [] : ["inbox"], include_personal_drive: false,
  } } };
  const manifestPath = join(f.root, "brain.manifest.json");
  writeFileSync(manifestPath, JSON.stringify(m));
  await f.postReceipt({ source, kind: "microsoft", status: "ready", run_id: "prior", lane: "manual",
    started_at: BEFORE, completed_at: BEFORE, walk_complete: true, files_seen: 1,
    docs_added: 1, docs_updated: 0, docs_unchanged: 0, docs_refused: 0, docs_failed: 0 });
  const providerPages = pages || Array.from({ length: workload === "both" ? 2 : 1 }, (_, i) => ({
    value: [], "@odata.deltaLink": `https://graph.microsoft.com/v1.0/fixture-delta-${i}`,
  }));
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  const result = await runDailyRefresh({
    plan: { ready: true, enabled: true, manifest_path: manifestPath, identity: { id: "fixture" },
      sources: [{ key: "microsoft", source_names: [source], run_key: "microsoft",
        class: "machine-pull", owner: "daily-task", status: "ready" }] },
    acquireLock: () => ({ assertOwned() {}, release() {} }), now: () => new Date(NOW), home: f.root,
    readFreshness: async () => {
      const inventory = await sourceInventory(f.env, { now: Date.parse(NOW) });
      return Object.fromEntries(inventory.rows.map(row => [row.name, { kind: row.kind, ...row.receipt }]));
    },
    runSource: async () => {
      f.seen.runs++;
      await cmdIngestProvider(m, manifestPath, { from: "microsoft" }, {
        withSourceIngestLock: async (_options, run) => run({ assertOwned() {} }),
        resolveBaseUrl: async () => ORIGIN, resolveAdminKey: () => readFileSync(f.keyPath, "utf8"),
        oauth: {
          providerAccessToken: async () => ({ accessToken: "synthetic-provider-proof" }),
          loadProviderSyncState: () => ({}),
          saveProviderSyncState: (_provider, _source, state) => {
            saves++;
            if (saveFailure) throw new Error("synthetic cursor save failure");
            writeFileSync(statePath, JSON.stringify(state), { mode: 0o600 });
          },
        },
        sync: async options => {
          try { return await syncMicrosoftGraph({ ...options, includeCalendar: workload !== "mail" }); }
          catch (error) { syncError = error.code; throw error; }
        },
        fetchImpl: async () => {
          f.seen.provider++;
          assert.ok(providerPages.length > 0, "the real delta walk cannot silently repeat a page");
          const { status = 200, ...body } = providerPages.shift();
          return Response.json(body, { status });
        },
        listStoredSourceFamilies: async () => new Set(),
        requestIngestBatch: async () => assert.fail("a quiet walk has no documents to send"),
        postSourceReceipt: async (_base, _key, row) => {
          if (row.status !== "indexing") {
            terminalReceipts.push(row);
            if (row.provider_check_complete) {
              assert.ok(saves > 0, "boundary proof is published only after cursor persistence");
              assert.ok(readFileSync(statePath, "utf8").length > 0);
            }
          }
          return f.postReceipt(row);
        },
      });
      return { status: "complete" };
    },
  });
  return { ...f, result, saves, syncError, terminalReceipts,
    inventory: await sourceInventory(f.env, { now: Date.parse(NOW) }) };
}

for (const workload of ["mail", "calendar", "both"]) {
  test(`quiet Microsoft ${workload} reaches delta persistence and durable daily evidence`, async t => {
    const f = await microsoftDailyCase(t, { workload });
    assert.equal(f.seen.provider, workload === "both" ? 2 : 1);
    assert.equal(f.seen.runs, 1);
    assert.equal(f.seen.receipts, 3);
    assert.equal(f.saves, 1);
    assert.equal(f.result.status, "complete");
    assert.equal(f.result.sources[0].check_verified, true);
    assert.equal(f.result.sources[0].no_change, true);
    assert.equal(f.result.sources[0].freshness_advanced, false);
    const receipt = f.inventory.rows[0].receipt;
    assert.equal(receipt.latest_run.metrics_version, 1);
    assert.equal(receipt.latest_run.walk_complete, true);
    assert.equal(receipt.latest_run.provider_check_complete, true);
    assert.equal(receipt.last_check_at, NOW);
    assert.equal(receipt.last_ingest_receipt_at, NOW, "a certified check advances source freshness");
    assert.equal(receipt.last_successful_run_at, BEFORE, "quiet checks preserve accepted-work history");
    assert.equal(receipt.complete_history_through, null);
    const [status] = dailyFreshnessRows({ sources: [{ key: "microsoft", source_names: ["mailbox"] }] },
      { sources: f.inventory.rows, as_of: NOW });
    assert.equal(status.current_state, "checked");
  });
}

for (const [name, options, code] of [
  ["incomplete walk", { pages: [{ value: [] }] }, "missing_delta_link"],
  ["expired cursor", { pages: [{ status: 410 }] }, "cursor_expired"],
  ["provider error", { pages: [{ status: 403 }] }, null],
  ["cursor persistence failure", { saveFailure: true }, null],
]) {
  test(`Microsoft daily ${name} stays failed through durable receipt readback`, async t => {
    const f = await microsoftDailyCase(t, options);
    assert.equal(f.seen.provider, 1);
    assert.equal(f.seen.runs, 1);
    assert.equal(f.seen.receipts, 3);
    if (code) assert.equal(f.syncError, code);
    assert.equal(f.result.status, "failed");
    assert.notEqual(f.result.sources[0].check_verified, true);
    assert.notEqual(f.terminalReceipts.at(-1).provider_check_complete, true);
    assert.equal(f.inventory.rows[0].receipt.latest_run.provider_check_complete, false);
    assert.equal(f.inventory.rows[0].receipt.last_check_at, BEFORE);
  });
}

test("Microsoft boundary proof persists only on a ready completed receipt", async t => {
  const f = fixture(t);
  const arms = [
    ["ready", true, true, true],
    ["error", true, true, false],
    ["ready", false, true, false],
    ["ready", true, false, false],
  ];
  for (const [index, [status, walk, proof, expected]] of arms.entries()) {
    await f.postReceipt({ source: "mailbox", kind: "microsoft", run_id: `run-${index}`, status,
      started_at: NOW, completed_at: NOW, walk_complete: walk, provider_check_complete: proof,
      files_seen: 0, docs_added: 0, docs_updated: 0, docs_unchanged: 0, docs_refused: 0, docs_failed: 0 });
    const row = f.db.prepare("SELECT provider_check_complete FROM sync_runs WHERE run_id=?").get(`run-${index}`);
    assert.ok(row, "each arm reached durable receipt persistence");
    assert.equal(row.provider_check_complete, Number(expected));
  }
  assert.equal(f.seen.receipts, arms.length);
});

test("permanent provider refusals remain visible through Worker receipts, sources, load and daily verification", async t => {
  const f = fixture(t);
  const m = { client: { slug: "owner", timezone: "UTC" }, brain: { domain: "brain.example.invalid" },
    corpora: { microsoft: { enabled: true, source: "mailbox", mail_folder_ids: ["inbox"], include_personal_drive: false },
      upload: { enabled: false } } };
  const manifestPath = join(f.root, "brain.manifest.json");
  writeFileSync(manifestPath, JSON.stringify(m));
  let saved = null;
  let sends = 0;
  let scannerRefusals = 0;
  const logs = [];
  t.mock.method(console, "log", line => logs.push(String(line)));
  t.mock.method(console, "warn", line => logs.push(String(line)));
  const commands = { ingestProvider: (manifest, path, flags) => cmdIngestProvider(manifest, path, flags, {
    withSourceIngestLock: async (_options, run) => run({ assertOwned() {} }),
    resolveBaseUrl: async () => ORIGIN, resolveAdminKey: () => readFileSync(f.keyPath, "utf8"),
    oauth: { providerAccessToken: async () => ({}), loadProviderSyncState: () => saved || {},
      saveProviderSyncState: (_provider, _source, state) => { saved = state; } },
    sync: async () => ({ documents: [{ source_type: "microsoft", source_id: "fixture_item",
      title: "Synthetic private title", content: ["-----BEGIN", "PRIVATE KEY-----"].join(" "),
      metadata: {}, uri: null }],
      deletions: [], outcome: { kind: "completed" }, walk_complete: true, provider_check_complete: true,
      cursor_can_advance: true, proposed_cursor: { page: "next" }, warnings: [] }),
    requestIngestBatch: async ({ docs }) => {
      sends++;
      const response = await f.call(new Request(`${ORIGIN}/api/admin/brain/ingest/batch`, { method: "POST",
        headers: { "Content-Type": "application/json", "X-Admin-Key": readFileSync(f.keyPath, "utf8") },
        body: JSON.stringify({ docs }) }));
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.results[0].status, "refused", "the real Worker scanner decision was reached");
      assert.deepEqual(body.results[0].labels, ["private_key_header"]);
      scannerRefusals++;
      return body;
    },
    listStoredSourceFamilies: async () => new Set(),
    postSourceReceipt: async (_base, _key, row) => f.postReceipt(row),
  }) };
  const result = await runDailyRefresh({
    plan: { ready: true, enabled: true, manifest_path: manifestPath, identity: { id: "fixture" },
      sources: [{ key: "microsoft", source_names: ["mailbox"], run_key: "microsoft",
        class: "machine-pull", owner: "daily-task", status: "ready" }] },
    acquireLock: () => ({ assertOwned() {}, release() {} }), now: () => new Date(NOW), home: f.root,
    readFreshness: async () => Object.fromEntries((await sourceInventory(f.env, { now: Date.parse(NOW) })).rows
      .map(row => [row.name, { kind: row.kind, ...row.receipt }])),
    runSource: async () => cmdLoad(manifestPath, { only: "microsoft", allowPartialRefresh: true,
      lifecycleLockOptions: isolatedLifecycleOptions(f.root),
      commands, probes: { microsoft: async () => ({ connected: true }) }, log: line => logs.push(String(line)) }),
  });
  assert.equal(sends, 1, "the daily run reached real provider delivery");
  assert.equal(scannerRefusals, 1, "the actual scanner refusal was acknowledged");
  assert.equal(saved?.cursor.page, "next");
  assert.equal(result.status, "partial");
  assert.equal(result.sources[0].check_verified, true);
  assert.equal(result.sources[0].no_change, false);
  assert.equal(result.sources[0].docs_withheld, 1);
  const inventory = await cmdSources(manifestPath, { resolveAdminKey: () => readFileSync(f.keyPath, "utf8"),
    fetchImpl: (_url, init) => f.call(new Request(`${ORIGIN}/api/admin/brain/sources`, init)) });
  const receipt = inventory.sources[0].receipt;
  assert.equal(receipt.status, "ready");
  assert.equal(receipt.latest_run.outcome, "partial");
  assert.equal(receipt.latest_run.docs_refused, 1);
  assert.equal(receipt.latest_run.docs_withheld, 1);
  assert.deepEqual(receipt.latest_run.withheld_reasons, { credential_detected: 1 });
  assert.equal(receipt.last_successful_run_at, null, "withheld work is not an accepted document");
  assert.equal(receipt.complete_history_through, null, "withheld content never proves complete history");
  assert.equal(receipt.last_check_at, NOW);
  const [status] = dailyFreshnessRows({ sources: [{ key: "microsoft", source_names: ["mailbox"] }] }, inventory);
  assert.equal(status.current_state, "checked");
  assert.equal(status.docs_withheld, 1);
  const readDailyStatus = async inventoryValue => {
    for (const platform of ["darwin", "win32"]) {
      let scheduleReads = 0;
      const lines = [];
      const result = await cmdDaily(["status", manifestPath], {
        platform, schedulerOptions: { platform, home: f.root },
        // The simulated platform must not reach host-only LaunchAgent probes on a Linux or Windows runner.
        existingSchedulerOwners: [],
        schedulerAdapter: { read: () => { scheduleReads++; return { exists: false }; } },
        planDailyRefresh: async () => ({ enabled: true, identity: { id: "v1-fixture" }, cron: "0 8 * * *", timezone: "UTC",
          sources: [{ key: "microsoft", source_names: ["mailbox"], class: "machine-pull", owner: "daily-task", status: "ready" }] }),
        readSourceInventory: async () => inventoryValue, log: line => lines.push(line),
      });
      assert.equal(scheduleReads, 1, "status uses the injected native scheduler");
      assert.equal(result.sources.length, 1);
      if (result.sources[0].docs_withheld) assert.match(lines.join("\n"), /1 item set aside \(1 item held by the credential safety check for review\)/);
      else {
        assert.equal(result.sources[0].last_withheld_count, 1, "the historical measurement remains in the diagnostic receipt");
        assert.doesNotMatch(lines.join("\n"), /last withholding:/);
      }
    }
  };
  await readDailyStatus(inventory);
  assert.match(logs.join("\n"), /1 item\(s\) withheld by design/);
  assert.doesNotMatch(logs.join("\n"), /Synthetic private|BEGIN PRIVATE KEY|fixture_item/);
  // A quiet next delta must not erase the previous measured withholding count.
  const later = "2026-10-11T12:00:00.000Z";
  await f.postReceipt({ source: "mailbox", kind: "microsoft", status: "ready", run_id: "later",
    started_at: later, completed_at: later, walk_complete: true, provider_check_complete: true,
    files_seen: 0, docs_added: 0, docs_updated: 0, docs_unchanged: 0, docs_refused: 0, docs_failed: 0 });
  const after = await sourceInventory(f.env, { now: Date.parse(later) });
  assert.equal(after.rows[0].receipt.latest_run.outcome, "empty");
  assert.deepEqual(after.rows[0].receipt.last_withheld, {
    at: NOW, count: 1, reasons: { credential_detected: 1 },
  });
  const [afterStatus] = dailyFreshnessRows({ sources: [{ key: "microsoft", source_names: ["mailbox"] }] },
    { ...after, sources: after.rows });
  assert.equal(afterStatus.last_withheld_count, 1);
  await readDailyStatus({ ...after, sources: after.rows });
  const insert = f.db.prepare("INSERT INTO sync_runs (run_id,source,lane,started_at,finished_at) VALUES (?,'mailbox','manual',?,?)");
  for (let index = 0; index < 5000; index++) insert.run(`filler_${index}`, Date.parse(BEFORE), Date.parse(BEFORE));
  const newest = "2026-10-12T12:00:00.000Z";
  await f.postReceipt({ source: "mailbox", kind: "microsoft", status: "ready", run_id: "newest",
    started_at: newest, completed_at: newest, walk_complete: true, provider_check_complete: true,
    files_seen: 2, docs_added: 0, docs_updated: 0, docs_unchanged: 0, docs_refused: 2, docs_failed: 0,
    refusal_reason: providerWithheldReason(2) });
  const paged = await cmdSources(manifestPath, { json: true, silent: true,
    resolveAdminKey: () => readFileSync(f.keyPath, "utf8"),
    fetchImpl: (_url, init) => f.call(new Request(`${ORIGIN}/api/admin/brain/sources`, init)) });
  assert.ok(f.db.prepare("SELECT count(*) AS n FROM sync_runs").get().n > 5000, "a second receipt page was required");
  assert.deepEqual(paged.sources[0].receipt.last_withheld, {
    at: newest, count: 2, reasons: { credential_detected: 2 },
  }, "bounded receipt-page merging retains the newest withholding aggregate");
});

test("microsoft durable withholding preserves calendar and credential causes with an exact sum", async t => {
  const f = fixture(t);
  const reason = providerWithheldReason({
    calendar_event_incomplete: 1,
    credential_detected: 1,
  });
  const base = {
    source: "fixture", kind: "microsoft", status: "ready", run_id: "mixed-causes",
    started_at: NOW, completed_at: NOW, walk_complete: true, provider_check_complete: true,
    files_seen: 2, docs_added: 0, docs_updated: 0, docs_unchanged: 0, docs_refused: 2, docs_failed: 0,
    refusal_reason: reason,
  };
  await f.postReceipt(base);
  const read = async () => (await sourceInventory(f.env, { now: Date.parse(NOW) })).rows[0];
  const positive = await read();
  assert.equal(f.seen.receipts, 1, "the mixed-cause receipt reached durable validation");
  assert.deepEqual(positive.receipt.latest_run.withheld_reasons, {
    calendar_event_incomplete: 1,
    credential_detected: 1,
  });
  assert.equal(positive.receipt.latest_run.docs_withheld, 2);
  assert.equal(providerWithheldCheckAt("microsoft", positive.receipt.latest_run), NOW,
    "the exact-sum mixed cause is the green control");

  const rejected = [
    { label: "sum mismatch", mutation: { docs_refused: 3 } },
    {
      label: "noncanonical key order",
      mutation: { refusal_reason: 'provider_withheld_v1:{"credential_detected":1,"calendar_event_incomplete":1}' },
    },
    {
      label: "unknown reason",
      mutation: { refusal_reason: 'provider_withheld_v1:{"calendar_event_incomplete":1,"future_policy":1}' },
    },
    {
      label: "zero count",
      mutation: { refusal_reason: 'provider_withheld_v1:{"calendar_event_incomplete":0,"credential_detected":2}' },
    },
  ];
  for (const [index, arm] of rejected.entries()) {
    const before = f.seen.receipts;
    await f.postReceipt({ ...base, run_id: `mixed-rejected-${index}`, ...arm.mutation });
    assert.equal(f.seen.receipts, before + 1, `${arm.label}: receipt validation was reached`);
    const row = await read();
    assert.equal(providerWithheldCheckAt("microsoft", row.receipt.latest_run), null, arm.label);
  }
  assert.equal(providerWithheldCheckAt("slack", positive.receipt.latest_run), null,
    "a calendar cause cannot be reassigned to a non-calendar provider kind");
});

for (const kind of ["microsoft", "slack", "notion", "dropbox", "hubspot", "quickbooks"]) {
  test(`${kind} stores only closed withholding evidence and rejects unproven checks`, async t => {
    const f = fixture(t);
    const base = { source: "fixture", kind, status: "ready", run_id: "fixture",
      started_at: NOW, completed_at: NOW, walk_complete: true, provider_check_complete: true,
      files_seen: 1, docs_added: 0, docs_updated: 0, docs_unchanged: 0, docs_refused: 1, docs_failed: 0,
      refusal_reason: providerWithheldReason(1) };
    await f.postReceipt(base);
    const read = async () => (await sourceInventory(f.env, { now: Date.parse(NOW) })).rows[0];
    assert.equal(providerWithheldCheckAt(kind, (await read()).receipt.latest_run), NOW, "positive control reaches real storage");
    assert.equal((await read()).receipt.last_ingest_receipt_at, NOW, "every supported provider advances its completed read");
    assert.equal((await read()).receipt.last_successful_run_at, null, "a completed read does not invent accepted work");
    for (const mutation of [
      { refusal_reason: 'provider_withheld_v1:{"future_policy":1}' },
      { refusal_reason: 'provider_withheld_v1:{"credential_detected":1,"content":"synthetic"}' },
      { refusal_reason: providerWithheldReason(2) },
      { docs_refused: 2 }, { docs_failed: 1 }, { status: "error" },
      { walk_complete: false }, { provider_check_complete: false }, { files_seen: 0 },
    ]) {
      const before = f.seen.receipts;
      await f.postReceipt({ ...base, ...mutation });
      assert.equal(f.seen.receipts, before + 1, "every negative case reached the receipt decision");
      const row = await read();
      assert.equal(providerWithheldCheckAt(kind, row.receipt.latest_run), null);
      assert.notEqual(row.receipt.last_check_at, NOW);
    }
  });
}

test("completed Zoom reconciliation reaches owner status without borrowing a delivery date", async t => {
  const { freshnessReport } = await import("../worker/src/lib/store-d1.js");
  const f = await zoomCase(t, { pages: [{ meetings: [] }] });
  assert.equal(f.seen.provider, 1);
  assert.equal(f.row.receipt.zoom.state, "checked");
  assert.equal(f.row.receipt.last_check_at, NOW);
  assert.equal(f.row.freshness.state, "ok");
  for (const [age, state] of [[0, "ok"], [86400001, "stale"]]) {
    const [source] = (await freshnessReport(f.env, { now: Date.parse(NOW) + age })).sources;
    assert.equal(source.state, state);
    assert.equal(source.last_check_at, NOW);
    assert.equal(source.last_complete_sweep_at, null);
  }
});
