import assert from "node:assert/strict";
import test from "node:test";
import { ownerSourceRows } from "../operations/owner-checklist.mjs";
import { ownerSystemStatus } from "../worker/src/lib/system-status.js";
import worker from "../worker/src/index.js";
import { sourceModuleHarness } from "./helpers/source-module-harness.mjs";
import { runDailyRefreshCli } from "../operations/daily-refresh-run.mjs";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freshnessReport } from "../worker/src/lib/store-d1.js";
import { createProductFixture } from "../worker/test/product-contract-fixture.mjs";
import { inventoryOwnerSourceStatus, ownerSourceStatus } from "../worker/src/lib/owner-source-status.js";
import { dailyFreshnessRows } from "../brain.mjs";
import { handleMcp } from "../worker/src/lib/mcp-endpoint.js";
import { ANSWER_ERROR_MESSAGES } from "../worker/src/lib/answer-render.js";

const NOW = Date.parse("2026-12-05T15:00:00.000Z");
const current = {
  name: "gmail", kind: "gmail", state: "ok", source_status: "ready",
  documents: 10000, days_since_ingest: 0, expected_every_days: 1,
  last_good_run_at: "2026-12-05T14:00:00.000Z",
  gmail_unreadable_count: 22,
  gmail_set_aside_count: 22, gmail_set_aside_reasons: { malformed_mime: 22 },
};
const scheduling = { now: NOW, daily: { runnable: true, sourceNames: ["gmail", "drive"] } };
const runnableSchedule = { installed: true, enabled: true, plan_matches_registered_definition: true,
  registered_node_usable: true, registered_runner_usable: true };
function rows(source) {
  const result = ownerSourceRows([source], scheduling);
  assert.ok(result.length, "real owner checklist projection was reached");
  return result.join("\n");
}

test("22 unreadable emails stay OK with a count and a plain reason", () => {
  const line = rows(current);
  assert.match(line, /OK.*Gmail is up to date/);
  assert.match(line, /22 emails.*unusual formats.*nothing you need to do/i);
  assert.doesNotMatch(line, /needs attention|could not finish|malformed_mime/);
});

test("a draining backlog gives the confirmed date and automatic continuation", () => {
  const line = rows({ ...current, state: "indexing", continuation: "catching_up",
    coverage: { confirmed_range: { through: "2026-12-03T23:00:00.000Z" }, last_progress_at: "2026-12-05T14:00:00.000Z" } });
  assert.match(line, /Catching up.*caught up through 2026-12-03.*finish on its own/);
  assert.doesNotMatch(line, /OK.*up to date/);
});

test("an expired Google sign-in takes priority over saved omissions", () => {
  const line = rows({ ...current, state: "broken", issue_code: "AUTH_EXPIRED" });
  assert.match(line, /Needs you.*Reconnect your Google account/);
  assert.doesNotMatch(line, /OK.*up to date|nothing you need to do/i);
});

test("months-old evidence cannot be promoted by an ok state or small omission count", () => {
  const line = rows({ ...current, days_since_ingest: 92, last_good_run_at: "2026-09-04T14:00:00.000Z" });
  assert.match(line, /Needs you/);
  assert.doesNotMatch(line, /OK|up to date|finish on its own/);
});

test("stalled indexing cannot borrow a prior good run", () => {
  const line = rows({ ...current, state: "indexing", days_since_ingest: 92,
    last_good_run_at: "2026-09-04T14:00:00.000Z",
    coverage: { last_progress_at: "2026-09-04T14:00:00.000Z" } });
  assert.match(line, /Needs you/);
  assert.doesNotMatch(line, /finish on its own/);
});

test("more than 25 omissions requires review instead of reassurance", () => {
  const line = rows({ ...current, gmail_unreadable_count: 26, gmail_set_aside_count: 26, gmail_set_aside_reasons: { malformed_mime: 26 } });
  assert.match(line, /Needs you.*26 emails/);
  assert.doesNotMatch(line, /nothing you need to do/i);
});

test("owner status carries the same tier while preserving original evidence", async () => {
  const original = structuredClone(current);
  let reads = 0;
  const result = await ownerSystemStatus({}, {
    health: async () => ({ status: "ok", accepting_documents: true }),
    diagnose: async () => null,
    freshness: async () => { reads++; return { sources: [{ ...current, zone: null }] }; },
    vectorReadiness: async () => null,
  }, { now: NOW });
  assert.equal(reads, 1, "real freshness decision was reached");
  assert.equal(result.sources.length, 1);
  assert.equal(result.sources[0].owner_status.tier, "ok");
  assert.match(result.sources[0].owner_status.sentence, /22 emails/);
  assert.equal(result.sources[0].state, "ok");
  assert.deepEqual(current, original, "presentation never mutates source evidence");
});

test("public health explicitly separates source freshness from reachability", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  let sourceReads = 0;
  const env = { STORAGE: "d1", DB: { prepare(sql) {
    if (/install_state/.test(sql)) return { first: async () => ({ schema_version: 75 }) };
    if (/FROM sources s/.test(sql)) return { all: async () => {
      sourceReads++;
      return { results: [{ name: "gmail", kind: "gmail", status: "ready", registered: 1,
        expected_refresh_seconds: 86400, last_ingest_at: "2026-09-04T14:00:00.000Z" }] };
    } };
    throw new Error("unavailable synthetic sub-read");
  } } };
  const res = await worker.fetch(new Request("https://fixture.invalid/health"), env, {});
  const body = await res.json();
  assert.equal(sourceReads, 1, "the real SQL freshness classifier was reached");
  assert.equal(body.sources_stale, 1);
  assert.equal(body.ok, true, "writer readiness retains its existing meaning");
  assert.match(body.source_status_summary, /1 source update.*not fully confirmed.*saved records/i);
});

test("MCP health includes source tiers without changing document evidence", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const harness = await sourceModuleHarness(new URL("../components/brain-mcp.mjs", import.meta.url));
  const calls = [];
  const { result: runTool } = harness({ PROFILE: "owner-assistant", call: async path => {
    calls.push(path);
    if (path === "/api/admin/brain/freshness?status_only=1") return { sources: [{ ...current,
      documents: null, documents_with_searchable_text: null,
      days_since_ingest: 92, last_good_run_at: "2026-09-04T14:00:00.000Z" }] };
    return { rows: [{ source: "gmail", documents: 10000 }] };
  } }, "runTool");
  const result = await runTool("brain_health", {});
  assert.ok(calls.includes("/api/admin/brain/documents"), "real MCP document read reached");
  assert.ok(calls.includes("/api/admin/brain/freshness?status_only=1"), "real MCP source decision reached");
  assert.equal(result.rows[0].documents, 10000);
  assert.equal(result.source_statuses[0].tier, "needs_you");
});

test("both MCP answer paths carry the tiers and retain excerpts during an answer outage", async () => {
  const url = new URL("https://fixture.invalid/mcp");
  const localMcp = await sourceModuleHarness(new URL("../components/brain-mcp.mjs", import.meta.url));
  const question = "What does the saved service document say?";
  const excerpt = "The synthetic service starts on December 6.";
  const statuses = [
    ownerSourceStatus(current, { now: NOW }),
    ownerSourceStatus({ ...current, state: "indexing", continuation: "catching_up" }, { now: NOW }),
    ownerSourceStatus({ ...current, kind: "drive", state: "indexing", continuation: "catching_up",
      coverage: { confirmed_range: { through: "2026-12-03T23:00:00Z" } } }, { now: NOW }),
    ownerSourceStatus({ ...current, issue_code: "AUTH_EXPIRED" }, { now: NOW }),
  ];
  for (const outage of [false, true]) {
    const response = { source_statuses: statuses,
      ...(outage ? { answer_error: ANSWER_ERROR_MESSAGES.keyMissing } : {}),
      results: [{ n: 1, source: "gmail", title: "Service note", snippet: excerpt,
        ts: "2026-12-05", text_reliable: true, date_reliable: true }] };
    let localReads = 0;
    const { result } = localMcp({ PROFILE: "owner-assistant", call: async path => {
      assert.equal(path, "/api/rag/think");
      localReads++;
      return response;
    } }, "runTool");
    const local = await result("brain_think", { q: question });
    let hostedReads = 0;
    const req = new Request(url, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1,
      method: "tools/call", params: { name: "ask", arguments: { question } } }) });
    const hosted = (await (await handleMcp({}, req, url, { grant: { profile: "librarian" },
      think: async () => { hostedReads++; return response; } })).json()).result;
    assert.equal(localReads, 1);
    assert.equal(hostedReads, 1);
    for (const output of [local, hosted.structuredContent]) {
      const [tiny, gmail, drive, reconnect] = output.source_statuses;
      assert.equal(tiny.label, "OK");
      assert.match(tiny.sentence, /22 emails.*nothing you need to do/);
      assert.equal(gmail.label, "Catching up");
      assert.match(gmail.sentence, /caught-up-through date has not been recorded.*next scheduled run/);
      assert.equal(drive.label, "Catching up");
      assert.match(drive.sentence, /caught up through 2026-12-03/);
      assert.equal(reconnect.label, "Needs you");
      assert.match(reconnect.sentence, /Reconnect your Google account/);
      assert.ok(output.results[0].snippet.includes(excerpt));
      assert.equal(output.answer_status, undefined, "a finalized available reading is not an unavailable-answer status");
      assert.match(output.answer, /Coverage:.*Missing or counted twice:.*Estimates:.*How to check:/s);
      if (outage) assert.match(output.answer, /Answer-service status:.*reconnected/);
    }
    assert.match(hosted.content[0].text, /OK: Gmail.*Catching up: Gmail.*Catching up: Google Drive.*Needs you: Gmail/s);
  }
});

test("daily owner line uses tiers while its stored finish status stays unchanged", async t => {
  const home = mkdtempSync(join(tmpdir(), "calmstatus-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const manifestPath = join(home, "brain.manifest.json");
  writeFileSync(manifestPath, "{}\n");
  const output = [], receipts = [];
  let runs = 0;
  const plan = { ready: true, enabled: true, identity: { id: "v1-calmstatus" },
    manifest_path: manifestPath, max_runtime_minutes: 45, sources: [
      { key: "gmail", run_key: "gmail", source_names: ["gmail"], class: "machine-pull", owner: "daily-task", status: "ready" },
    ] };
  const result = await runDailyRefreshCli(manifestPath, {
    home, platform: "linux", brainModule: {}, buildPlan: async () => plan,
    inspectSchedule: () => runnableSchedule,
    acquireLock: () => ({ assertOwned() {}, release() {} }), readUpdateTransaction: () => null,
    runSource: async () => { runs++; return { status: "partial", more_history: true }; },
    readFreshness: async () => ({ gmail: { kind: "gmail", last_successful_run_at: "2026-12-05T14:00:00.000Z",
      coverage: { confirmed_range: { through: "2026-12-03T23:00:00.000Z" }, last_progress_at: "2026-12-05T14:00:00.000Z" } } }),
    writeReceipt: receipt => receipts.push(receipt), writeFailureLog: () => {}, log: line => output.push(line),
    now: () => new Date(NOW),
  });
  assert.equal(runs, 32, "real daily continuation budget was exhausted");
  assert.equal(result.sources[0].status, "deferred");
  assert.ok(receipts.some(row => row.kind === "daily_refresh_source" && row.status === "deferred"));
  assert.match(output.join("\n"), /Catching up.*caught up through 2026-12-03.*finish on its own/);
});

const fileEvidence = { version: 2, operation_class: "drive_changes_check", error_class: "file_attention",
  retry_state: "owner_action", reason_counts: { no_text_layer: 2 }, feed_caught_up: true, retained_old_count: 0 };

test("two image-only PDFs are a small omission through real SQL and both owner projections", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const f = await createProductFixture();
  t.after(() => f.close());
  const at = "2026-12-05T14:00:00.000Z";
  f.raw(`INSERT INTO sources(name,kind,status,created_at,last_ingest_at,expected_refresh_seconds,stale_reason)
    VALUES ('drive','drive','error',?,?,86400,'INGEST_FAILED')`, at, "2026-09-01T14:00:00.000Z");
  f.raw(`INSERT INTO sync_runs(run_id,source,lane,started_at,finished_at,walk_complete,
    metrics_version,docs_failed,docs_refused,error,failure_evidence)
    VALUES ('synthetic-check','drive','incremental',?,?,0,1,2,0,'INGEST_FAILED',?)`,
    NOW - 7200000, NOW - 3600000, JSON.stringify(fileEvidence));
  const saved = await f.post("/api/admin/brain/ingest", { source_type: "drive", source_id: "synthetic-readable",
    title: "Synthetic readable file", content: "A readable synthetic source record for the source-status fixture." },
    { "X-Admin-Key": f.env.ADMIN_KEY });
  assert.equal(saved.status, 200, "the actual storage path saved the readable control");
  const before = f.first("SELECT status,stale_reason,last_ingest_at FROM sources WHERE name='drive'");
  const report = await freshnessReport(f.env, { now: NOW });
  assert.equal(report.sources.length, 1, "the actual source SQL projection was reached");
  const source = report.sources[0];
  assert.equal(source.source_status, "error", "graded freshness preserves the recorded diagnostic state");
  assert.equal(source.state, "review", "a verified millisecond-clock check can report review while retaining the error receipt");
  assert.equal(source.failed_documents, 2, "the diagnostic count is retained");
  assert.equal(source.owner_status.tier, "ok");
  assert.match(source.owner_status.sentence, /2 files.*2 image-only PDFs/);
  assert.match(rows(source), /OK.*2 image-only PDFs/);
  assert.equal(source.documents, 1);
  assert.equal(source.documents_with_searchable_text, 1);
  const status = await f.worker.fetch(new Request("https://brain.invalid/api/admin/brain/freshness?status_only=1",
    { headers: { "X-Admin-Key": f.env.ADMIN_KEY } }), f.env, {});
  assert.equal(status.status, 200);
  const [statusSource] = (await status.json()).sources;
  assert.equal(statusSource.documents, null);
  assert.equal(statusSource.documents_with_searchable_text, null);
  assert.equal(statusSource.state, source.state);
  assert.equal(statusSource.coverage.live_updates.state, source.coverage.live_updates.state);
  assert.equal(statusSource.owner_status.tier, "ok");
  assert.match(rows(statusSource), /OK.*2 image-only PDFs.*did not measure/);
  assert.doesNotMatch(rows(statusSource), /nothing you need to do|no records|\b0\b|stale/i);
  f.raw(`INSERT INTO sources(name,kind,status,created_at) VALUES ('other-mailbox','gmail','ready',?)`, at);
  const statusReadStart = f.seen.sql.length;
  const reading = await f.post("/api/rag/think", { q: "What does the Drive source record say?", source: "drive" },
    { "X-Admin-Key": f.env.ADMIN_KEY });
  assert.equal(reading.status, 200);
  assert.deepEqual((await reading.json()).source_statuses, [statusSource.owner_status]);
  const statusQueries = f.seen.sql.map((sql, index) => ({ sql, binds: f.seen.binds[index] })).slice(statusReadStart);
  const scopedStatus = statusQueries.find(row => /ORDER BY inventory\.name/.test(row.sql));
  const scopedRuns = statusQueries.find(row => /source_rank/.test(row.sql));
  assert.ok(!statusQueries.some(row => /WITH source_storage/.test(row.sql)));
  assert.match(scopedStatus.sql, /WHERE s\.name IN \(\?1\)/);
  assert.match(scopedRuns.sql, /WHERE sr\.source IN \(\?1\)/);
  assert.deepEqual(scopedStatus.binds, ["drive"]);
  assert.deepEqual(scopedRuns.binds, ["drive"]);
  assert.deepEqual(f.first("SELECT status,stale_reason,last_ingest_at FROM sources WHERE name='drive'"), before);
  const stale = await freshnessReport(f.env, { now: NOW + 93 * 86400000 });
  assert.equal(stale.sources[0].owner_status.tier, "needs_you", "an old file-hold receipt never certifies currentness");
});

test("inventory projection reports small file holds but never borrows a failed network check", () => {
  const row = { kind: "drive", freshness: { state: "review", coverage: {}, days_since_ingest: 92 },
    receipt: { status: "error", latest_run: { lane: "incremental", started_at: "2026-12-05T13:00:00.000Z",
      finished_at: "2026-12-05T14:00:00.000Z", docs_failed: 2 } }, last_failure: fileEvidence };
  assert.equal(inventoryOwnerSourceStatus(row, { now: NOW }).tier, "ok");
  assert.equal(inventoryOwnerSourceStatus({ ...row,
    last_failure: { ...fileEvidence, error_class: "network", feed_caught_up: false } }, { now: NOW }).tier, "needs_you");
});

test("old and new Gmail omission counters are not added together", () => {
  const status = ownerSourceStatus({ ...current, gmail_set_aside_count: 22,
    gmail_set_aside_reasons: { malformed_mime: 22 } }, { now: NOW });
  assert.equal(status.tier, "ok");
  assert.match(status.sentence, /22 emails/);
  assert.doesNotMatch(status.sentence, /44|malformed_mime/);
});

test("different Gmail omission measurements remain visible without claiming a union", () => {
  const status = ownerSourceStatus({ ...current, gmail_unreadable_count: 3,
    gmail_set_aside_count: 1, gmail_set_aside_reasons: { message_oversize: 1 } }, { now: NOW });
  assert.match(status.sentence, /3 emails/);
  assert.match(status.sentence, /latest set-aside check: 1/);
  assert.doesNotMatch(status.sentence, /4 emails/);
});

test("an unknown catch-up date stays unknown and absent progress cannot promise completion", () => {
  const source = { ...current, state: "indexing", continuation: "catching_up" };
  const pending = ownerSourceStatus(source, { now: NOW, scheduled: true });
  assert.equal(pending.tier, "catching_up");
  assert.match(pending.sentence, /date has not been recorded/);
  assert.doesNotMatch(pending.sentence, /caught up through 2026/);
  assert.equal(ownerSourceStatus({ ...source, last_good_run_at: null, days_since_ingest: null },
    { now: NOW, scheduled: true }).tier, "needs_you");
});

test("an empty readable source and a saved snapshot do not get an up-to-date claim", () => {
  assert.equal(ownerSourceStatus({ ...current, documents: 0 }, { now: NOW }).tier, "needs_you");
  const saved = ownerSourceStatus({ kind: "upload", state: "manual", days_since_ingest: 92, issue_code: "AUTH_EXPIRED" }, { now: NOW });
  assert.equal(saved.tier, null);
  assert.match(saved.sentence, /saved copy.*92 days ago/);
  assert.doesNotMatch(saved.sentence, /up to date/);
});

test("an unavailable MCP freshness read still returns the available inventory", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const harness = await sourceModuleHarness(new URL("../components/brain-mcp.mjs", import.meta.url));
  let reads = 0, freshnessReads = 0;
  const { result: runTool } = harness({ PROFILE: "owner-assistant", call: async path => {
    reads++;
    if (path === "/api/admin/brain/freshness?status_only=1") { freshnessReads++; throw new Error("synthetic unavailable read"); }
    return { rows: [{ documents: 1 }] };
  } }, "runTool");
  const result = await runTool("brain_health", {});
  assert.equal(reads, 2, "the unavailable freshness decision was reached");
  assert.equal(freshnessReads, 1, "the failing source read was actually injected");
  assert.equal(result.rows[0].documents, 1);
  assert.match(result.source_status_summary, /could not be checked/);
});

test("added MCP source detail cannot turn an in-budget inventory into a size refusal", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const harness = await sourceModuleHarness(new URL("../components/brain-mcp.mjs", import.meta.url));
  const documents = { rows: [], padding: "x".repeat(63500) };
  let reads = 0, freshnessReads = 0;
  const { result: runTool } = harness({ PROFILE: "owner-assistant", call: async path => {
    reads++;
    if (path === "/api/admin/brain/freshness?status_only=1") { freshnessReads++; return { sources: Array.from({ length: 50 }, () => current) }; }
    return documents;
  } }, "runTool");
  const result = await runTool("brain_health", {});
  assert.equal(reads, 2, "both real MCP reads reached their injected boundaries");
  assert.equal(freshnessReads, 1, "the fifty-source size pressure was actually injected");
  assert.equal(result.padding, documents.padding, "the document receipt is retained");
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 64000, "health metadata respects the existing MCP budget");
});

test("an invalid or future explicit check clock cannot borrow a rounded age", () => {
  for (const last_good_run_at of ["invalid", "2099-01-01T00:00:00.000Z"]) {
    const status = ownerSourceStatus({ ...current, last_good_run_at }, { now: NOW });
    assert.equal(status.tier, "needs_you", "the explicit invalid check decision is reached");
  }
});

test("multiple current legs do not create an unnecessary owner action", () => {
  const inventory = { as_of: new Date(NOW).toISOString(), sources: ["one", "two"].map(name => ({
    name, kind: "microsoft", freshness: { state: "ok", days_since_ingest: 0 },
    receipt: { status: "ready", last_successful_run_at: "2026-12-05T14:00:00.000Z" },
  })) };
  const [row] = dailyFreshnessRows({ sources: [{ key: "microsoft", source_names: ["one", "two"] }] }, inventory);
  assert.equal(row.last_successful_run_at, "2026-12-05T14:00:00.000Z", "the original aggregation is reached");
  assert.equal(row.owner_status.tier, "ok");
});

test("a denied Drive folder asks for folder access rather than another sign-in", () => {
  const source = { name: "drive", kind: "drive", state: "broken", issue_code: "REMOTE_PERMISSION_DENIED",
    last_failure: { version: 2, operation_class: "drive_approved_root", error_class: "auth",
      retry_state: "owner_action", reason_counts: {}, feed_caught_up: false, retained_old_count: 0 } };
  const line = rows(source);
  assert.match(line, /Needs you.*Restore access to the connected Google Drive folder/);
  assert.doesNotMatch(line, /Reconnect/);
  assert.match(rows({ ...source, issue_code: "AUTH_EXPIRED" }), /Needs you.*Reconnect your Google account/);
});

test("a verified quiet check takes precedence over months-old accepted work", () => {
  const status = ownerSourceStatus({ kind: "gmail", state: "ok", status: "complete", check_verified: true,
    last_good_run_at: "2026-09-01T14:00:00.000Z", last_check_at_after: "2026-12-05T14:00:00.000Z" }, { now: NOW });
  assert.equal(status.tier, "ok", "the quiet-check decision is reached without inventing accepted work");
});

test("daily small Drive holds are OK only for a new check from this invocation", async t => {
  const home = mkdtempSync(join(tmpdir(), "calm-drive-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const path = join(home, "brain.manifest.json");
  writeFileSync(path, "{}\n");
  const start = new Date(NOW).toISOString(), end = new Date(NOW + 1000).toISOString();
  const run = { lane: "incremental", started_at: start, finished_at: end, docs_failed: 2,
    docs_refused: 0, metrics_version: 1, outcome: "failed" };
  for (const [replayed, multiple, openReview] of [[false, false], [true, false], [false, true], [false, false, true]]) {
    const latest = openReview ? { ...run, run_id: "current", docs_failed: 0 } : run;
    const evidence = openReview ? { ...fileEvidence, reason_counts: { removal_hold: 1 } } : fileEvidence;
    let calls = 0, reads = 0;
    const lines = [], receipts = [];
    const result = await runDailyRefreshCli(path, {
      home, platform: "linux", brainModule: {}, readUpdateTransaction: () => null,
      buildPlan: async () => ({ ready: true, enabled: true, identity: { id: "v1-calmfile" }, manifest_path: path,
        sources: [{ key: "google_drive", run_key: "google_drive", source_names: multiple ? ["drive", "other"] : ["drive"], class: "machine-pull", owner: "daily-task", status: "ready" }] }),
      acquireLock: () => ({ assertOwned() {}, release() {} }),
      runSource: async () => { calls++; return { status: "partial", partial: 1 }; },
      readFreshness: async () => ({ drive: { kind: "drive", status: "error", state: "review",
        last_successful_run_at: "2026-09-01T14:00:00.000Z", last_failure: evidence,
        latest_run: ++reads === 1 && !replayed ? { ...latest, run_id: "previous", finished_at: "2026-09-01T14:00:00.000Z" } : latest } }),
      writeReceipt: row => receipts.push(row), writeFailureLog() {}, log: line => lines.push(line),
      now: () => new Date(calls ? NOW + 2000 : NOW),
    });
    assert.equal(calls, 1, "the actual Drive execution boundary was reached");
    assert.equal(reads, 2, "both actual inventory decisions were reached");
    if (openReview) {
      assert.equal(result.sources[0].check_verified, true);
      assert.equal(result.sources[0].status, "partial");
      assert.match(lines.join("\n"), /Needs you: Google Drive: .*removal review/);
      assert.doesNotMatch(lines.join("\n"), /Ask your installer to check the refresh/);
      assert.doesNotMatch(lines.join("\n"), /Newer records may be missing. Say|The last update did not finish/);
      continue;
    }
    assert.equal(result.sources[0].status, "failed", "the original conservative finish record is retained");
    assert.equal(receipts.find(row => row.kind === "daily_refresh_source").check_verified, false);
    assert.match(lines.join("\n"), replayed || multiple ? /Needs you/ : /OK.*Google Drive is up to date/);
    if (!replayed && !multiple) assert.match(lines.join("\n"), /2 image-only PDFs/);
  }
});

test("inventory with no readable records does not reassure about its omissions", () => {
  const status = inventoryOwnerSourceStatus({ kind: "gmail", storage: { physical_documents: 2, readable_documents: 0 },
    freshness: { state: "ok" }, receipt: { status: "ready", last_successful_run_at: "2026-12-05T14:00:00.000Z",
      gmail_set_aside_count: 1, gmail_set_aside_reasons: { malformed_mime: 1 } } }, { now: NOW });
  assert.equal(status.tier, "needs_you", "the inventory presentation decision is reached");
  assert.match(status.sentence, /No readable records are saved here/);
});

test("retained oversize Drive files are not counted twice across the same receipt", () => {
  const status = ownerSourceStatus({ kind: "drive", state: "review", checked_at: "2026-12-05T14:00:00.000Z",
    documents: 1000, failed_documents: 14, docs_withheld: 14, withheld_reasons: { drive_file_too_large: 14 },
    last_failure: { ...fileEvidence, reason_counts: { oversize: 14 }, retained_old_count: 14 } }, { now: NOW });
  assert.equal(status.tier, "ok", "14 retained files are one measured set, below the 25-item cutoff");
  assert.equal((status.sentence.match(/14 files/g) || []).length, 1);
});

test("daily backlog words require a runnable schedule and use progress after the run", async t => {
  const home = mkdtempSync(join(tmpdir(), "calm-backlog-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const path = join(home, "brain.manifest.json");
  writeFileSync(path, "{}\n");
  for (const scheduled of [true, false]) {
    let runs = 0, reads = 0;
    const lines = [];
    const result = await runDailyRefreshCli(path, { home, platform: "linux", brainModule: {},
      inspectSchedule: () => ({ ...runnableSchedule, registered_runner_usable: scheduled }),
      readUpdateTransaction: () => null, acquireLock: () => ({ assertOwned() {}, release() {} }),
      buildPlan: async () => ({ ready: true, enabled: true, identity: { id: "v1-calmbacklog" }, manifest_path: path,
        sources: [{ key: "gmail", run_key: "gmail", class: "machine-pull", owner: "daily-task", status: "ready" }] }),
      runSource: async () => { runs++; return { status: "partial", more_history: true }; },
      readFreshness: async () => { reads++; return { gmail: { kind: "gmail", state: "stale",
        last_successful_run_at: "2026-09-01T14:00:00.000Z", coverage: {
          last_progress_at: runs ? "2026-12-05T14:59:00.000Z" : "2026-09-01T14:00:00.000Z",
          confirmed_range: { through: runs ? "2026-12-03T23:00:00.000Z" : "2026-09-01T14:00:00.000Z" },
        } } }; }, writeReceipt() {}, writeFailureLog() {}, log: line => lines.push(line), now: () => new Date(NOW),
    });
    assert.equal(runs, 32, "the real continuation budget was reached");
    assert.equal(result.sources[0].status, "deferred", "the saved outcome retains its original meaning");
    assert.equal(reads, 2, "the owner projection re-read progress after execution");
    assert.match(lines.join("\n"), scheduled ? /Catching up.*caught up through 2026-12-03/ : /Needs you.*Gmail/s);
    if (!scheduled) assert.doesNotMatch(lines.join("\n"), /next scheduled run/);
  }
});

test("a current weekly source respects its cadence without hiding months-old data", () => {
  const weekly = ownerSourceStatus({ ...current, expected_every_days: 7,
    days_since_ingest: 5, last_good_run_at: "2026-11-30T14:00:00.000Z" }, { now: NOW });
  assert.equal(weekly.tier, "ok", "a source inside its declared refresh period does not invent an owner task");
  assert.match(weekly.sentence, /last checked on 2026-11-30.*newer records have not been checked/);
  assert.doesNotMatch(weekly.sentence, /is up to date/);
  const old = ownerSourceStatus({ ...current, expected_every_days: 365,
    days_since_ingest: 92, last_good_run_at: "2026-09-04T14:00:00.000Z" }, { now: NOW });
  assert.equal(old.tier, "needs_you", "a long configured cadence cannot hide months-old evidence");
});

test("a verified bank safety-net check does not invent an owner task", () => {
  const status = ownerSourceStatus({ kind: "bank_activity", state: "ok", status: "complete", check_verified: true,
    reason_code: "bank_safety_net_checked", last_check_at_after: "2026-12-05T14:00:00.000Z" }, { now: NOW });
  assert.equal(status.tier, "ok");
});

test("a current cloud-owned source distinguishes laptop deferral from a required bridge repair", () => {
  const source = { ...current, status: "deferred", reason_code: "refresh_owner_held" };
  assert.equal(ownerSourceStatus({ ...source, reason: "Cloud refresh owns this source; laptop work was deferred." }, { now: NOW }).tier, "ok");
  assert.equal(ownerSourceStatus({ ...source, reason: "This source needs its compatible saved-checkpoint bridge before laptop refresh can continue." }, { now: NOW }).tier, "needs_you");
});

test("a recent provider rate limit waits for its automatic retry without an owner task", () => {
  const status = ownerSourceStatus({ ...current, state: "broken", status: "failed", issue_code: "RATE_LIMITED" }, { now: NOW, scheduled: true });
  assert.equal(status.tier, "catching_up");
  assert.match(status.sentence, /service asked us to wait/);
});

test("a busy connection and unreadable data explain different outcomes", async () => {
  const { customApiOwnerMessage } = await import("../worker/src/lib/custom-api-visibility.js");
  assert.equal(customApiOwnerMessage("RUN_BUSY", "order feed"), "The order feed is already updating.");
  assert.equal(customApiOwnerMessage("INVALID_RESPONSE", "order feed"),
    "The order feed returned data the Brain could not safely understand. The saved data was left unchanged.");
});

test("open conversations are catching up while a failed capture still needs attention", async () => {
  const { ownerStatusSummary } = await import("../worker/src/lib/owner-source-status.js");
  const { readSource } = await import("../worker/src/lib/owner-status-sources.js");
  const texts = { name: "texts", kind: "imessage", state: "stale", source_status: "ready",
    reason_code: "IMESSAGE_OPEN_CONVERSATIONS", expected_every_days: 1, days_since_ingest: 0 };
  const status = ownerSourceStatus(texts, { now: NOW });
  assert.equal(status.tier, "catching_up");
  assert.match(ownerStatusSummary([status]), /1 source is catching up/);
  const rendered = readSource(texts, { last_ingest_at: new Date(NOW).toISOString() }, [texts],
    { now: NOW, clock: { when: () => "today" } });
  assert.match(rendered.line, /catching up/i);
  assert.doesNotMatch(rendered.line, /stale|needs you/i);
  assert.equal(rendered.needs, undefined);
  assert.match(rendered.delay, /conversations that are not loaded yet/);
  const broken = { ...texts, status: "failed", source_status: "error" };
  const failed = ownerSourceStatus(broken, { now: NOW });
  assert.equal(failed.tier, "needs_you");
  const view = source => readSource(source, {}, [source], { now: NOW, clock: { when: () => "today" } });
  const fault = view({ ...broken, owner_status: failed });
  assert.ok(fault.needs, "the status report preserves a failed capture");
  assert.doesNotMatch(fault.line, /catching up/i);
  const waiting = view({ ...texts, load_state: { id: "texts_wait" } });
  assert.equal(waiting.delay, rendered.delay);
  assert.equal(waiting.line.split("Texts are catching up.").length, 2);
  const repair = view({ ...texts, load_state: { id: "repair" } });
  assert.ok(repair.needs, "a judged repair takes precedence over an old wait reason");
  assert.doesNotMatch(repair.line, /catching up/i);
});
