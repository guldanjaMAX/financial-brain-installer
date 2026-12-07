import assert from "node:assert/strict";
import { test } from "node:test";
import { dailyFreshnessRows } from "../../brain.mjs";

import { providerNoChangeCheckAt } from "../src/lib/source-receipt.js";
import { sourceInventory } from "../src/lib/store-d1.js";
import { createProductFixture } from "./product-contract-fixture.mjs";

const PRIOR = "2026-07-04T08:00:00.000Z";
const FINISHED = "2026-07-05T08:00:00.000Z";

test("first Drive check with 32 unclassified failures stays red while retaining accepted work", async t => {
  const fixture = await createProductFixture();
  t.after(() => fixture.close());
  const response = await fixture.post("/api/admin/brain/source-receipt", {
    source: "sample-source", kind: "drive", status: "error", lane: "incremental", run_id: "mixed-run",
    started_at: PRIOR, completed_at: FINISHED, files_seen: 34, docs_added: 2,
    docs_updated: 0, docs_unchanged: 0, docs_refused: 0, docs_failed: 32,
    walk_complete: false, complete_sweep: false, provider_check_complete: false, issue_code: "INGEST_FAILED",
  }, { "X-Admin-Key": fixture.env.ADMIN_KEY });
  assert.equal(response.status, 200);
  const inventory = await sourceInventory(fixture.env, { now: Date.parse(FINISHED) });
  const source = inventory.rows.find(row => row.source_id === "sample-source");
  assert.equal(source.receipt.last_successful_run_at, FINISHED);
  assert.equal(source.receipt.latest_run.outcome, "partial");
  assert.equal(source.receipt.latest_run.docs_added, 2);
  assert.equal(source.receipt.latest_run.docs_failed, 32);
  assert.equal(source.freshness.state, "broken");
  assert.match(source.freshness.reason, /latest update did not finish/);
  assert.equal(source.receipt.last_check_at, null);
  assert.equal(source.receipt.complete_history_through, null);
  const [daily] = dailyFreshnessRows({ sources: [{
    key: "google_drive", source_names: ["sample-source"], class: "machine-pull", owner: "daily-task",
  }] }, { sources: [{ ...source, name: source.source_id }] });
  assert.equal(daily.current_state, "broken");
  assert.equal(daily.last_run_outcome, "partial");
  assert.equal(daily.last_successful_run_at, FINISHED);
  assert.match(daily.reason, /latest update did not finish/);
});

async function recordReceipt(t, overrides) {
  const fixture = await createProductFixture();
  t.after(() => fixture.close());
  const receipt = {
    source: "sample-source", kind: "drive", status: "ready", lane: "incremental",
    walk_complete: true, complete_sweep: false, provider_check_complete: true,
    files_seen: 5, docs_added: 0, docs_updated: 0, docs_unchanged: 0,
    docs_refused: 0, docs_failed: 0,
    ...overrides,
  };
  async function post(body) {
    const response = await fixture.post("/api/admin/brain/source-receipt", body, {
      "X-Admin-Key": fixture.env.ADMIN_KEY,
    });
    assert.equal(response.status, 200);
  }
  await post({
    ...receipt, run_id: "prior-run", docs_added: 1, docs_refused: 0, docs_failed: 0,
    checkpoint_pending: undefined, started_at: PRIOR, completed_at: PRIOR,
  });
  await post({ ...receipt, run_id: "latest-run", started_at: PRIOR, completed_at: FINISHED });
  return fixture.first("SELECT last_ingest_at, stale_reason FROM sources WHERE name=?", receipt.source);
}

const cases = [
  ["completed Drive check with seen files", {}, FINISHED, null],
  ["Drive without a completed provider check", { provider_check_complete: false }, PRIOR, "NO_VERIFIED_WORK"],
  ["completed Drive check with zero files", { files_seen: 0 }, FINISHED, null],
  ["incomplete Drive walk with zero files", { files_seen: 0, walk_complete: false }, PRIOR, "NO_VERIFIED_WORK"],
  ["quiet Drive check with previously set-aside files", {
    files_seen: 0, docs_refused: 2,
    refusal_reason: 'provider_withheld_v1:{"drive_file_too_large":2}',
  }, FINISHED, null],
  ["Drive set-aside with a real failure", {
    files_seen: 0, docs_refused: 2, docs_failed: 1,
    refusal_reason: 'provider_withheld_v1:{"drive_file_too_large":2}',
  }, PRIOR, "INGEST_FAILED"],
  ["Drive with a refusal", { docs_refused: 1 }, PRIOR, "NO_VERIFIED_WORK"],
  ["Drive with a failure", { docs_failed: 1 }, PRIOR, "INGEST_FAILED"],
  ["pending Drive checkpoint with accepted work", {
    checkpoint_pending: true, walk_complete: false, provider_check_complete: false, docs_added: 1,
  }, PRIOR, "DRIVE_CHECKPOINT_PENDING"],
  ["completed Gmail check with seen files", { kind: "gmail" }, FINISHED, null],
  ["Gmail without a completed provider check", { kind: "gmail", provider_check_complete: false }, PRIOR, "NO_VERIFIED_WORK"],
];

for (const [name, overrides, last_ingest_at, stale_reason] of cases) {
  test(name, async t => {
    assert.deepEqual({ ...await recordReceipt(t, overrides) }, { last_ingest_at, stale_reason });
  });
}

test("Drive quiet check requires a valid seen-file count and zero failed documents", () => {
  const run = {
    status: "ready", outcome: "empty", metrics_version: 1,
    walk_complete: true, provider_check_complete: true,
    files_seen: 5, docs_added: 0, docs_updated: 0, docs_unchanged: 0,
    docs_refused: 0, docs_failed: 0, started_at: PRIOR, finished_at: FINISHED,
  };
  assert.equal(providerNoChangeCheckAt("drive", { ...run, files_seen: undefined }), null);
  assert.equal(providerNoChangeCheckAt("drive", { ...run, docs_failed: 1 }), null);
});
