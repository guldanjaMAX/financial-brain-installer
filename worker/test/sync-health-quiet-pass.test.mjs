import assert from "node:assert/strict";
import { test } from "node:test";

import { mkdtempSync, realpathSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { renderCliCommands } from "../../operations/cli-guidance.mjs";
import { cmdSources, dailyFreshnessRows } from "../../brain.mjs";
import { coverageGapReport, freshnessReport, sourceInventory, sourceFreshnessCounts } from "../src/lib/store-d1.js";
import { providerNoChangeCheckAt } from "../src/lib/source-receipt.js";
import { createProductFixture } from "./product-contract-fixture.mjs";

const ACCEPTED = "2026-07-04T08:00:00.000Z";
const STARTED = "2026-07-07T08:00:00.000Z";
const FINISHED = "2026-07-07T08:10:00.000Z";
const NOW = Date.parse(FINISHED) + 3 * 3600000;
const quietKinds = [
  { kind: "imessage", files_seen: 5, cadence: 3600 },
  { kind: "whatsapp", files_seen: 0, cadence: 3600 },
  { kind: "whatsapp", files_seen: 4, cadence: 3600 },
  { kind: "drive" }, { kind: "gmail" }, { kind: "imap" },
  { kind: "calendar", provider_check_complete: true },
  { kind: "microsoft", provider_check_complete: true },
  { kind: "upload", files_seen: 0 }, { kind: "upload", files_seen: 4 },
];

async function post(fixture, path, body) {
  const response = await fixture.post(path, body, { "X-Admin-Key": fixture.env.ADMIN_KEY });
  assert.equal(response.status, 200, `${path} reached the route decision`);
  return response.json();
}

async function scenario(t, { kind = "drive", cadence = 86400,
  reportAfterHours = cadence === 3600 ? 1 : 3, priorReview = false, ...overrides } = {}) {
  const now = Date.parse(FINISHED) + reportAfterHours * 3600000;
  t.mock.method(Date, "now", () => now);
  const fixture = await createProductFixture();
  t.after(() => fixture.close());
  const source = "sample-source";
  await post(fixture, "/api/admin/brain/source-expectation", {
    source, kind, expected_refresh_seconds: cadence,
  });
  const receipt = {
    source, kind, status: "ready", lane: "incremental", walk_complete: true,
    complete_sweep: false, files_seen: 0, docs_added: 0, docs_updated: 0,
    docs_unchanged: 0, docs_refused: 0, docs_failed: 0,
    started_at: STARTED, completed_at: FINISHED,
  };
  await post(fixture, "/api/admin/brain/source-receipt", {
    ...receipt, run_id: "accepted-run", files_seen: 2, docs_added: 2,
    started_at: ACCEPTED, completed_at: ACCEPTED,
  });
  if (priorReview) {
    await post(fixture, "/api/admin/brain/source-receipt", {
      ...receipt, run_id: "prior-review", walk_complete: false,
      started_at: "2026-07-07T07:00:00.000Z", completed_at: "2026-07-07T07:01:00.000Z",
    });
    assert.equal(fixture.first("SELECT stale_reason FROM sources WHERE name=?", source).stale_reason, "NO_VERIFIED_WORK");
  }
  const before = fixture.first("SELECT * FROM sources WHERE name=?", source);
  const sent = { ...receipt, run_id: "latest-run", ...overrides };
  await post(fixture, "/api/admin/brain/source-receipt", sent);
  const run = fixture.first("SELECT * FROM sync_runs WHERE run_id=?", sent.run_id);
  assert.ok(run, "the persisted receipt decision was reached");
  assert.equal(run.metrics_version, sent.docs_refused === undefined || sent.docs_failed === undefined ? 0 : 1);
  assert.equal(run.walk_complete, sent.walk_complete ? 1 : 0);
  const row = fixture.first("SELECT * FROM sources WHERE name=?", source);
  // Use the source-aware projection requested by the unified route.
  const report = await coverageGapReport(fixture.env, { now, includeSources: true });
  assert.equal(report.unavailable, false);
  const readsBefore = fixture.seen.sql.length;
  const unified = await post(fixture, "/api/rag/unified", { q: "synthetic notes", limit: 5, rerank: 0 });
  assert.ok(fixture.seen.sql.slice(readsBefore).some(sql => /SELECT inventory\.\*/.test(sql)),
    "unified reached the source coverage decision even when it omits an empty gaps field");
  const direct = report.gaps.filter(gap => gap.source === source);
  const routed = (unified.gaps || []).filter(gap => gap.source === source);
  assert.ok(report.sources.some(row => row.name === source), "the comparison includes this source");
  assert.deepEqual(routed, direct, "the real retrieval route preserves source gaps");
  const fresh = (await freshnessReport(fixture.env, { now })).sources.find(row => row.name === source);
  const inventoryRead = await sourceInventory(fixture.env, { now });
  const inventory = { as_of: new Date(now).toISOString(), sources: inventoryRead.rows };
  const item = inventory.sources.find(row => row.name === source);
  assert.ok(fresh && item, "both owner surfaces reached this source");
  return { fixture, source, before, row, run, now, gaps: direct, fresh, item, inventory };
}

for (const arm of quietKinds) {
  test(`quiet ${arm.kind} walk with ${arm.files_seen || 0} rows is current without invented work`, async t => {
    const f = await scenario(t, arm);
    assert.equal(f.gaps.some(g => ["sync_review", "coverage_stale", "never_synced"].includes(g.type)), false,
      JSON.stringify(f.gaps));
    assert.equal(f.row.stale_reason, null);
    assert.equal(f.row.last_ingest_at, FINISHED);
    assert.equal(f.row.document_count, f.before.document_count);
    assert.equal(f.row.last_complete_sweep_at, f.before.last_complete_sweep_at);
    assert.equal(f.fresh.state, "ok");
    assert.equal(f.item.freshness.state, "ok");
    assert.match(f.item.freshness.reason, /checked, no changes/i);
    assert.equal(f.item.receipt.last_check_at, FINISHED);
    assert.equal(f.item.receipt.last_successful_run_at, ACCEPTED);
    assert.equal(f.item.receipt.latest_run.outcome, "empty", "run outcome remains measured zero work");
    assert.notEqual(f.fresh.coverage.history.state, "needs_attention");
    assert.notEqual(f.item.freshness.coverage.history.state, "needs_attention");
    const daily = dailyFreshnessRows({ sources: [{ key: f.source }] }, f.inventory);
    assert.equal(daily.length, 1);
    assert.equal(daily[0].last_run_outcome, "no_change");
    assert.equal(daily[0].current_state, "checked");
    f.fixture.seen.sql.length = 0;
    assert.deepEqual(await sourceFreshnessCounts(f.fixture.env, { now: f.now }), { total: 1, stale: 0, unscheduled: 0 });
    assert.equal(f.fixture.seen.sql.length, 1, "health counts retain one D1 statement");
  });
}

const negativeArms = [
  { label: "bounded", kind: "imessage", walk_complete: false },
  { label: "all refused", kind: "gmail", files_seen: 3, docs_refused: 3 },
  { label: "failed", kind: "imessage", docs_failed: 1, expected: "broken" },
  { label: "incomplete export folder", kind: "upload", walk_complete: false },
  { label: "calendar without boundary", kind: "calendar" },
  { label: "microsoft without boundary", kind: "microsoft" },
  { label: "unsupported kind", kind: "slack" },
  { label: "provider saw rows", kind: "drive", files_seen: 1 },
  { label: "refusal reason", kind: "gmail", refusal_reason: "synthetic refusal" },
  { label: "reversed clock", kind: "imessage", started_at: "2026-07-07T09:00:00.000Z" },
];

test("a saved Drive checkpoint keeps prior freshness and does not ask for owner review", async t => {
  const f = await scenario(t, { cadence: 604800, walk_complete: false,
    provider_check_complete: false, checkpoint_pending: true });
  assert.equal(f.row.last_ingest_at, ACCEPTED);
  assert.equal(f.row.last_complete_sweep_at, f.before.last_complete_sweep_at);
  assert.equal(f.item.receipt.last_successful_run_at, ACCEPTED);
  assert.equal(f.item.receipt.last_check_at, ACCEPTED);
  assert.equal(f.run.finished_at, Date.parse(FINISHED));
  assert.equal(f.run.docs_added, 0);
  assert.equal(f.fresh.state, "stale");
  assert.equal(f.item.freshness.state, "stale");
  assert.ok(f.gaps.some(g => g.type === "coverage_stale" && /checkpoint/i.test(g.detail) && g.remedy === "No action needed."));
  assert.ok(f.gaps.every(g => !["sync_review", "sync_broken"].includes(g.type)));
  assert.deepEqual(await sourceFreshnessCounts(f.fixture.env, { now: f.now }), { total: 1, stale: 1, unscheduled: 0 });
});
for (const { label, expected = "review", ...arm } of negativeArms) {
  test(`${label} retains its existing flagged state`, async t => {
    const f = await scenario(t, arm);
    assert.equal(f.fresh.state, expected);
    assert.equal(f.item.freshness.state, expected);
    assert.ok(f.gaps.some(g => g.type === (expected === "broken" ? "sync_broken" : "sync_review")));
    if (label === "failed") {
      const gap = f.gaps.find(g => g.type === "sync_broken");
      assert.equal(gap.lowers_confidence, true);
      assert.match(gap.detail, /^Messages stopped loading\. Nothing that came in after .* is here\./);
    }
    assert.equal(f.row.last_ingest_at, ACCEPTED);
    assert.equal(providerNoChangeCheckAt(arm.kind, f.item.receipt.latest_run), null);
    assert.equal(f.fresh.last_check_at, ACCEPTED, "the unverified walk is not an owner check");
  });
}

test("legacy unmeasured receipt retains its existing success behavior", async t => {
  const f = await scenario(t, { docs_refused: undefined, docs_failed: undefined });
  assert.equal(f.run.metrics_version, 0);
  assert.equal(f.fresh.state, "ok");
  assert.equal(f.row.last_ingest_at, FINISHED);
  assert.equal(f.item.receipt.last_successful_run_at, FINISHED);
  assert.equal(providerNoChangeCheckAt("drive", f.item.receipt.latest_run), null);
});

test("accepted work is green and a real safety review keeps its wording", async t => {
  const accepted = await scenario(t, { docs_added: 3, files_seen: 3, complete_sweep: true });
  assert.deepEqual(accepted.gaps, []);
  assert.equal(accepted.fresh.state, "ok");
  const safety = await scenario(t, { kind: "calendar", status: "error", issue_code: "SAFETY_REVIEW_REQUIRED" });
  assert.equal(safety.fresh.state, "review");
  assert.ok(safety.gaps.some(g => g.type === "sync_review" && /paused for safety review/.test(g.detail)));
});

test("quiet and bounded arms reach different decisions", async t => {
  const quiet = await scenario(t, { kind: "imessage" });
  const bounded = await scenario(t, { kind: "imessage", walk_complete: false });
  assert.notEqual(quiet.fresh.state, bounded.fresh.state, "uniform outcomes invalidate the harness");
  for (const f of [quiet, bounded]) assert.ok(f.gaps.every(g => !/paused|safety review/i.test(g.detail)));
});


test("only a genuine safety review uses pause wording", async t => {
  for (const { label, expected, ...arm } of negativeArms) {
    const f = await scenario(t, arm);
    assert.ok(f.gaps.length > 0, `${label} reached a coverage gap`);
    assert.ok(f.gaps.every(g => !/paused|safety review/i.test(g.detail)), label);
  }
});


async function sourceOutput(t, fixture) {
  const directory = realpathSync.native(mkdtempSync(join(process.env.HOME, "sync-cli-")));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const manifest = join(directory, "brain.manifest.json");
  const keyFile = join(directory, "fixture-admin-key");
  writeFileSync(manifest, JSON.stringify({ brain: { domain: "source-fixture.invalid" } }));
  writeFileSync(keyFile, fixture.env.ADMIN_KEY, { mode: 0o600 });
  const lines = [];
  const original = console.log;
  let requests = 0;
  console.log = (...parts) => lines.push(parts.join(" "));
  try {
    const inventory = await cmdSources(manifest, {
      flags: {}, resolveAdminKey: () => readFileSync(keyFile, "utf8"),
      fetchImpl: async (url, init) => {
        requests++;
        return fixture.worker.fetch(new Request(url, init), fixture.env, { waitUntil() {} });
      },
    });
    assert.ok(requests > 0, "the CLI read the real inventory route");
    return { inventory, manifest, output: lines.join("\n") };
  } finally { console.log = original; }
}

test("folder and historical wording survives inventory merging, CLI, and daily rows", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const fixture = await createProductFixture();
  t.after(() => fixture.close());
  await post(fixture, "/api/admin/brain/source-expectation", {
    source: "sample-archive", kind: "upload", expected_refresh_seconds: null,
  });
  await post(fixture, "/api/admin/brain/source-receipt", {
    source: "sample-archive", kind: "upload", status: "ready", run_id: "archive-load",
    started_at: ACCEPTED, completed_at: ACCEPTED, walk_complete: true,
    files_seen: 2, docs_added: 2, docs_updated: 0, docs_unchanged: 0, docs_refused: 0, docs_failed: 0,
  });
  assert.equal(fixture.first("SELECT metrics_version FROM sync_runs WHERE run_id='archive-load'").metrics_version, 1);
  for (const historical of [false, true]) {
    if (historical) {
      await post(fixture, "/api/admin/brain/source-receipt", {
        source: "sample-archive", kind: "upload", status: "error", run_id: "archive-failure",
        started_at: FINISHED, completed_at: FINISHED, walk_complete: false,
        files_seen: 1, docs_added: 0, docs_updated: 0, docs_unchanged: 0, docs_refused: 0, docs_failed: 1,
      });
      assert.equal(fixture.first("SELECT status FROM sources WHERE name='sample-archive'").status, "error");
      await post(fixture, "/api/admin/brain/source-retire", { source: "sample-archive", retired: true });
    }
    const reason = historical
      ? `historical: kept and searchable, not refreshed (retired by the owner on ${new Date(NOW).toISOString().slice(0, 10)})`
      : `not watched; changes only when files are loaded again; last loaded ${ACCEPTED.slice(0, 10)}`;
    const read = await sourceOutput(t, fixture);
    const row = read.inventory.sources[0];
    assert.equal(row.freshness.state, "manual");
    assert.equal(row.freshness.reason, reason);
    // The command says the state in the words of every other place. The reason stays in the row and in the daily report's data.
    assert.ok(read.output.includes(historical ? "is kept as it was. It stays searchable and is no longer updated." : "New files come in when you add them."), read.output);
    assert.doesNotMatch(read.output, /manual,|stale/i);
    const daily = dailyFreshnessRows({ sources: [{ key: "sample-archive" }] }, read.inventory);
    assert.equal(daily.length, 1);
    assert.equal(daily[0].current_state, "manual");
    assert.equal(daily[0].reason, reason);
    assert.equal(daily[0].next_run, reason);
  }
});

test("quiet CLI last ingest stays the last accepted-work receipt", async t => {
  const f = await scenario(t, { kind: "drive" });
  const read = await sourceOutput(t, f.fixture);
  assert.ok(read.output.includes(`last ingest ${ACCEPTED}`));
  assert.ok(read.output.includes(`checked ${FINISHED}; no changes`));
});


for (const kind of ["imessage", "whatsapp"]) {
  test(`${kind} quiet check still becomes stale after three missed hourly intervals`, async t => {
    const f = await scenario(t, { kind, cadence: 3600, reportAfterHours: 3 });
    assert.equal(f.row.stale_reason, null, "the quiet receipt cleared the operational review");
    assert.equal(f.row.last_ingest_at, FINISHED);
    assert.equal(f.fresh.state, "stale");
    assert.equal(f.item.freshness.state, "stale");
    assert.ok(f.gaps.some(g => g.type === "coverage_stale" && /about every 1 hour/.test(g.detail)));
    assert.ok(f.gaps.every(g => g.type !== "sync_review" && !/paused|safety review/i.test(g.detail)));
  });
}


test("the next certified quiet pass clears an existing zero-work review without a backfill", async t => {
  const f = await scenario(t, { kind: "imessage", cadence: 3600, priorReview: true });
  assert.equal(f.before.stale_reason, "NO_VERIFIED_WORK");
  assert.equal(f.row.stale_reason, null);
  assert.equal(f.fresh.state, "ok");
  assert.equal(f.item.receipt.last_successful_run_at, ACCEPTED);
  assert.ok(f.gaps.every(gap => gap.type !== "sync_review"));
});

test("the named stuck Drive run is superseded when the retry opens a new run", async t => {
  t.mock.method(Date, "now", () => NOW);
  const fixture = await createProductFixture();
  t.after(() => fixture.close());
  await post(fixture, "/api/admin/brain/source-expectation", {
    source: "sample-drive", kind: "drive", expected_refresh_seconds: 86400,
  });
  const oldStart = new Date(NOW - 9 * 3600000).toISOString();
  await post(fixture, "/api/admin/brain/source-receipt", {
    source: "sample-drive", kind: "drive", status: "indexing", run_id: "stuck-run", started_at: oldStart,
  });
  assert.equal(fixture.first("SELECT started_at FROM sync_runs WHERE run_id='stuck-run'").started_at, Date.parse(oldStart));
  const before = await freshnessReport(fixture.env, { now: NOW });
  assert.equal(before.sources[0].state, "broken");
  assert.ok(before.sources[0].reason.includes(oldStart));
  assert.doesNotMatch(before.sources[0].reason, /brain ingest|<manifest>|installer|local lock/);
  assert.match(before.sources[0].reason, /a new Drive refresh replaces it/);
  const cliRead = await sourceOutput(t, fixture);
  assert.match(cliRead.output, /Retry Drive:/);
  assert.ok(cliRead.output.includes(renderCliCommands(`brain ingest ${JSON.stringify(cliRead.manifest)} --from drive`)));
  await post(fixture, "/api/admin/brain/source-receipt", {
    source: "sample-drive", kind: "drive", status: "indexing", run_id: "retry-run", started_at: new Date(NOW).toISOString(),
  });
  const oldRun = fixture.first("SELECT * FROM sync_runs WHERE run_id='stuck-run'");
  assert.equal(oldRun.finished_at, NOW);
  assert.equal(oldRun.error, "superseded by a later sync attempt");
  assert.equal(fixture.first("SELECT COUNT(*) AS n FROM sync_runs WHERE finished_at IS NULL").n, 1);
  const after = await freshnessReport(fixture.env, { now: NOW });
  assert.equal(after.sources[0].state, "indexing");
});

for (const [cadence, hours, expected, age] of [[60, 0.05, "1 minute(s)", "3 minute(s)"], [1200, 1, "20 minute(s)", "1 hour(s)"], [3600, 3, "1 hour(s)", "3 hour(s)"], [86400, 72, "1 day(s)", "3 day(s)"]]) {
  test(`R9 human cadence and last-read age for ${cadence} seconds`, async t => {
    const f = await scenario(t, { kind: "imessage", cadence, reportAfterHours: hours });
    const gap = f.gaps.find(g => g.type === "coverage_stale");
    assert.ok(gap, "the source reached the stale cadence decision");
    assert.ok(gap.detail.includes(`about every ${expected}`));
    assert.ok(gap.detail.includes(`last read ${age} ago`));
    const control = await coverageGapReport(f.fixture.env, { now: Date.parse(FINISHED) + cadence * 1000 });
    assert.ok(control.gaps.every(g => g.type !== "coverage_stale"));
  });
}

for (const kind of ["imap", "iphone-backup", "imessage", "whatsapp", "microsoft", "legacy"]) test(`m5 ${kind} without a schedule has kind-neutral wording`, async t => {
  t.mock.method(Date, "now", () => NOW);
  const f = await createProductFixture(); t.after(() => f.close());
  await post(f, "/api/admin/brain/source-expectation", { source: "sample-manual", kind: kind === "legacy" ? "upload" : kind, expected_refresh_seconds: null });
  f.raw("UPDATE sources SET kind=?, last_ingest_at=?, last_complete_sweep_at=? WHERE name='sample-manual'", kind, ACCEPTED, ACCEPTED);
  const fresh = await freshnessReport(f.env, { now: NOW });
  const inventory = await sourceInventory(f.env, { now: NOW });
  assert.equal(fresh.sources.length, 1);
  assert.equal(inventory.rows.length, 1, "the source reached both report decisions");
  for (const reason of [fresh.sources[0].reason, inventory.rows[0].freshness.reason]) {
    assert.match(reason, /no refresh scheduled; last read 2026-07-04/);
    assert.doesNotMatch(reason, /add a file/);
  }
  f.raw("UPDATE sources SET expected_refresh_seconds=86400, last_ingest_at=? WHERE name='sample-manual'", new Date(NOW).toISOString());
  const control = await freshnessReport(f.env, { now: NOW });
  assert.equal(control.sources[0].state, "ok");
});

for (const kind of ["gmail", "drive", "calendar", "microsoft", "imap", "dropbox", "whatsapp", "upload"]) {
  test(kind + " error preserves its last quiet check separately from older work", async t => {
    const f = await scenario(t, { kind, provider_check_complete: true });
    const failedAt = new Date(f.now - 1000).toISOString();
    await post(f.fixture, "/api/admin/brain/source-receipt", {
      source: f.source, kind, status: "error", run_id: "failed-check", walk_complete: false,
      started_at: failedAt, completed_at: failedAt, docs_refused: 0, docs_failed: 1,
    });
    const [row] = (await sourceInventory(f.fixture.env, { now: f.now })).rows;
    assert.equal(row.receipt.latest_run.outcome, "failed");
    assert.equal(row.freshness.state, "broken");
    assert.equal(row.receipt.last_successful_run_at, ACCEPTED);
    assert.equal(row.receipt.last_check_at, FINISHED);
  });
}

for (const kind of ["bank_activity", "custom_api", "calendar", "microsoft"]) {
  test(kind + " without a document run uses its source observation", async t => {
    const fixture = await createProductFixture();
    t.after(() => fixture.close());
    fixture.raw("INSERT INTO sources(name,kind,status,created_at,last_ingest_at,expected_refresh_seconds) VALUES(?,?,'ready',?,?,86400)",
      kind, kind, ACCEPTED, FINISHED);
    const [row] = (await sourceInventory(fixture.env, { now: NOW })).rows;
    assert.equal(row.receipt.last_ingest_receipt_at, FINISHED);
    assert.equal(row.receipt.latest_run, null);
    assert.equal(row.receipt.last_check_at, FINISHED);
    const [status] = (await freshnessReport(fixture.env, { now: NOW })).sources;
    assert.equal(status.last_check_at, FINISHED);
    assert.equal(status.newest_item_at, null);
    const [daily] = dailyFreshnessRows({ sources: [{ key: kind }] }, { sources: [row], as_of: new Date(NOW).toISOString() });
    assert.equal(daily.current_state, "ok");
  });
}

test("only current, reliably dated items count across inventory pages", async t => {
  const { sourceInventoryScanPage } = await import("../src/lib/source-inventory-scan.js");
  const { createInventoryAccumulator } = await import("../src/lib/source-inventory-merge.js");
  const f = await scenario(t, { kind: "gmail" });
  for (const [index, stamp, reliable, deleted] of [[1, ACCEPTED, 1, null], [2, STARTED, 1, null],
    [3, FINISHED, 0, null], [4, FINISHED, 1, NOW]]) {
    f.fixture.raw(`INSERT INTO documents(doc_uid,source,source_id,ingested_at,content_hash,document_date,date_reliable,deleted_at)
      VALUES(?,?,?,?,?,?,?,?)`, f.source + ":" + index, f.source, String(index), NOW, String(index), Date.parse(stamp), reliable, deleted);
  }
  const merge = createInventoryAccumulator();
  let after = 0;
  for (let i = 0; i < 4; i++) {
    const page = await sourceInventoryScanPage(f.fixture.env, { now: NOW, after, limit: 1 });
    assert.equal(page.scan.scanned, 1);
    after = page.scan.through;
    merge.add({ sources: page.rows, families: page.families });
  }
  const [result] = merge.finish();
  assert.equal(result.storage.physical_documents, 3);
  assert.equal(result.receipt.newest_item_at, STARTED);
  const [source] = (await freshnessReport(f.fixture.env, { now: NOW })).sources;
  assert.equal(source.newest_item_at, STARTED);
  assert.equal(source.last_check_at, FINISHED);
});

import { runProviderConnector } from "../../connectors/provider-runtime.mjs";
import { syncQuickBooksOnline } from "../../connectors/quickbooks-online.mjs";
import { syncSlack } from "../../connectors/slack.mjs";
import { syncNotion } from "../../connectors/notion.mjs";
import { syncHubSpot } from "../../connectors/hubspot.mjs";

for (const [kind, adapter, page, bad] of [
  ["quickbooks", syncQuickBooksOnline, { QueryResponse: {} }, { QueryResponse: { Invoice: "missing" } }],
  ["slack", syncSlack, { ok: true, channels: [] }, { ok: true, channels: [], has_more: true }],
  ["notion", syncNotion, { results: [], has_more: false }, { results: [], has_more: true }],
  ["hubspot", syncHubSpot, { results: [] }, { results: [], paging: { next: {} } }],
]) {
  test(kind + " verifies an empty snapshot without asserting deletion authority", async t => {
    t.mock.timers.enable({ apis: ["Date"], now: NOW });
    const fixture = await createProductFixture();
    t.after(() => fixture.close());
    await post(fixture, "/api/admin/brain/source-expectation", { source: kind, kind, expected_refresh_seconds: 86400 });
    let calls = 0, posts = 0;
    const run = (response, at) => runProviderConnector({
      provider: kind, now: () => new Date(at), resolveAccess: async () => ({}),
      sync: () => adapter({ accessToken: fixture.env.ADMIN_KEY, realmId: "123456", entities: ["Invoice"],
        fetchImpl: async () => { calls++; return Response.json(response); } }),
      sendBatch: () => assert.fail("empty snapshot cannot send documents"),
      saveState: () => assert.fail("no cursor exists"),
      postReceipt: async (_, __, receipt) => { posts++; return post(fixture, "/api/admin/brain/source-receipt", receipt); },
    });
    const result = await run(page, FINISHED);
    assert.ok(calls > 0);
    assert.equal(posts, 2);
    assert.equal(result.outcome.kind, "partial");
    assert.equal(result.cursor_advanced, false);
    const read = async () => (await sourceInventory(fixture.env, { now: NOW })).rows[0];
    const row = await read();
    assert.equal(row.receipt.latest_run.walk_complete, true);
    assert.equal(row.receipt.last_successful_run_at, null);
    assert.equal(row.receipt.complete_history_through, null);
    assert.equal(row.receipt.last_check_at, FINISHED);
    assert.equal(row.freshness.state, "ok");
    assert.equal(dailyFreshnessRows({ sources: [{ key: kind }] }, { sources: [row], as_of: new Date(NOW).toISOString() })[0].current_state, "checked");
    assert.ok((await coverageGapReport(fixture.env, { now: NOW })).gaps.some(g => g.type === "history_unproven"));
    const prior = calls;
    await assert.rejects(run(bad, NOW));
    assert.ok(calls > prior);
    assert.equal(posts, 4);
    const failed = await read();
    assert.equal(failed.freshness.state, "broken");
    assert.equal(failed.receipt.last_check_at, FINISHED);
    assert.equal(failed.receipt.last_successful_run_at, null);
  });
}

for (const kind of ["calendar", "microsoft"]) {
  test(kind + " uses a later cloud observation without attributing an earlier quiet local run to it", async t => {
    const f = await scenario(t, { kind, provider_check_complete: true, reportAfterHours: 48 });
    assert.equal(f.item.freshness.state, "stale");
    const latest = f.now - 3600000;
    const stamp = new Date(latest).toISOString();
    f.fixture.raw("UPDATE sources SET last_ingest_at=? WHERE name=?", stamp, f.source);
    f.fixture.raw(`INSERT INTO refresh_sources(source,kind,binding,cursor_format,bridge_version,cursor,mode,last_success_at,outcome)
      VALUES(?,?,'{}','v1','v1','{}','cloud',?,'complete')`, f.source, kind, latest);
    const [row] = (await sourceInventory(f.fixture.env, { now: f.now })).rows;
    const [owner] = (await freshnessReport(f.fixture.env, { now: f.now })).sources;
    assert.equal(row.receipt.latest_run.finished_at, FINISHED);
    assert.equal(row.receipt.last_successful_run_at, ACCEPTED);
    assert.equal(owner.last_check_at, stamp);
    assert.equal(row.receipt.last_check_at, stamp);
    assert.equal(row.freshness.state, "ok");
    assert.equal(row.freshness.reason, "ran " + stamp);
    assert.doesNotMatch(row.freshness.reason, /no changes/);
    const [daily] = dailyFreshnessRows({ sources: [{ key: f.source }] }, { sources: [row], as_of: new Date(f.now).toISOString() });
    assert.equal(daily.last_check_at, stamp);
    assert.equal(daily.current_state, "ok");
    assert.equal(daily.owner_status.tier, "ok");
    assert.equal(daily.docs_failed, null, "a cloud check carries no local document counters");
    for (const [provider, at] of [["other", latest], [kind, f.now + 1]]) {
      f.fixture.raw("UPDATE refresh_sources SET kind=?,last_success_at=? WHERE source=?", provider, at, f.source);
      const [unconfirmed] = (await sourceInventory(f.fixture.env, { now: f.now })).rows;
      assert.equal(unconfirmed.receipt.latest_run.finished_at, FINISHED);
      assert.equal(unconfirmed.receipt.last_check_at, FINISHED);
      assert.equal(unconfirmed.freshness.state, "stale");
    }
  });
}
