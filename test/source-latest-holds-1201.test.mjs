import assert from "node:assert/strict";
import test from "node:test";
import { createProductFixture } from "../worker/test/product-contract-fixture.mjs";
import { coverageGapReport } from "../worker/src/lib/store-d1.js";
import { providerWithheldReason } from "../worker/src/lib/source-receipt.js";

for (const kind of ["calendar", "gmail", "drive"]) test(`${kind} omissions cannot borrow an older complete sweep`, async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-01T15:00:00.000Z") });
  const f = await createProductFixture();
  t.after(() => f.close());
  const post = async (id, stamp, extra) => {
    const receipt = { source: kind, kind, status: "ready", run_id: id, lane: "incremental",
      started_at: stamp, completed_at: stamp, files_seen: 1,
      docs_added: 1, docs_updated: 0, docs_unchanged: 0, docs_refused: 0, docs_failed: 0,
      walk_complete: true, provider_check_complete: true, complete_sweep: false, ...extra };
    const response = await f.post("/api/admin/brain/source-receipt", receipt, { "X-Admin-Key": f.env.ADMIN_KEY });
    assert.equal(response.status, 200);
    assert.ok(f.first("SELECT run_id FROM sync_runs WHERE run_id=?", id), "the real receipt write was reached");
  };
  await post("prior-sweep", "2026-11-30T15:00:00.000Z", { complete_sweep: true });
  const prior = f.first("SELECT last_complete_sweep_at FROM sources WHERE name=?", kind).last_complete_sweep_at;
  assert.ok(prior, "the regression starts with real complete-history evidence");
  await post("current-hold", "2026-12-01T15:00:00.000Z", { docs_added: 0, docs_refused: 1,
    refusal_reason: providerWithheldReason(kind === "drive" ? { drive_file_unsupported_type: 1 } : { credential_detected: 1 }) });
  const report = await coverageGapReport(f.env, { now: Date.parse("2026-12-01T15:00:01Z"), allowedSources: [kind] });
  assert.equal(report.unavailable, false);
  assert.ok(report.gaps.some(gap => gap.source === kind && gap.type === "history_unproven"),
    "a fresh checked date and old sweep cannot certify the currently missing evidence");
  assert.ok(report.gaps.some(gap => /latest|omission|unresolved/i.test(gap.detail)));
  assert.equal(f.first("SELECT last_complete_sweep_at FROM sources WHERE name=?", kind).last_complete_sweep_at, prior,
    "historical proof stays saved independently of the current gap");
  const response = await f.post("/api/rag/think", { q: "When is the scheduled review?" }, { "X-Admin-Key": f.env.ADMIN_KEY });
  assert.equal(response.status, 200, "missing evidence still produces an owner answer");
  const answer = await response.json();
  assert.ok(answer.answer?.trim());
  assert.notEqual(answer.refused, true);
  assert.match(answer.answer, /Coverage:.*Missing or counted twice:.*Estimates:.*How to check:/s);
  assert.ok(answer.gaps.some(gap => gap.source === kind && gap.type === "history_unproven"));
  assert.notEqual(answer.confidence.band, "High");
  assert.doesNotMatch(answer.answer, /Confidence:|\b(?:High|Medium|Low) confidence\b|\bconfidence[^\n]*\d+%/i);
  if (kind === "gmail") {
    await post("quiet-check", "2026-12-01T15:00:30.000Z", { files_seen: 0, docs_added: 0 });
    const quiet = await coverageGapReport(f.env, { now: Date.parse("2026-12-01T15:00:31Z"), allowedSources: [kind] });
    assert.ok(quiet.gaps.some(gap => gap.source === kind && gap.type === "history_unproven"),
      "a quiet Gmail window cannot erase an earlier immutable-message omission");
  }
  await post("resolved-check", "2026-12-01T15:01:00.000Z", { complete_sweep: kind === "gmail" });
  const resolved = await coverageGapReport(f.env, { now: Date.parse("2026-12-01T15:01:01Z"), allowedSources: [kind] });
  assert.equal(resolved.gaps.some(gap => gap.source === kind && gap.type === "history_unproven"), false,
    "the clean later check can retain its genuine historical proof");
});
