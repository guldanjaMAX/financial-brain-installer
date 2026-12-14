import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import * as brain from "../brain.mjs";
import { dailySlotCovered } from "../operations/daily-catchup.mjs";
import { runDailyRefresh } from "../operations/daily-refresh-run.mjs";
import { appendDailySourceFailure, dailyObservationStatus, observeDailyRun } from "../operations/daily-refresh-observation.mjs";
import { ownerSourceStatus } from "../worker/src/lib/owner-source-status.js";
import { checkpointGmailBatch } from "../operations/gmail-batch-window.mjs";
import { SOURCE_STALL_LIMIT } from "../operations/source-progress-policy.mjs";

import { fixture as gmailBatchFixture } from "./helpers/gmail-batch-fixture.mjs";
import { createProductFixture } from "../worker/test/product-contract-fixture.mjs";
import { sourceInventory } from "../worker/src/lib/store-d1.js";

const start = Date.parse("2026-01-02T09:00:00Z");
const syncId = (day, window) => "sync_" + (1 + day * 32 + window).toString(16).padStart(32, "0");
const plan = { ready: true, enabled: true, identity: { id: "v1-status" }, max_runtime_minutes: 1,
  cron: "0 9 * * *", timezone: "UTC", sources: [{ key: "gmail", run_key: "gmail", class: "machine-pull",
    owner: "daily-task", status: "ready", source_names: ["gmail"] }] };
const native = { installed: true, enabled: true, verified: true, plan_matches_registered_definition: true };
const iso = ms => new Date(ms).toISOString();

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "gmail-status-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  let ledger;
  let attempts = 0;
  return async ({ day = 0, advances = true, budgetOnly = true, auditMoved = false, resume = false } = {}) => {
    let clock = start + day * 86400000;
    const started = clock;
    const options = { home, now: () => new Date(clock), platform: "darwin", localTimezone: "UTC" };
    let revision = "a";
    let windows = 0;
    const receipts = [];
    const daily = await observeDailyRun(plan.identity, begin => runDailyRefresh({
      plan, now: options.now, beginObservation: begin, scheduledInvocation: true,
      acquireLock: () => ({ assertOwned() {}, release() {} }), readFreshness: () => ({}),
      writeReceipt: row => receipts.push(row),
      readCheckpoint: () => ({ checkpoint_revision: "sha256:" + revision.repeat(64), phase: "history", queued_work: 7 }),
      progressStore: { read: () => ledger, write: row => { ledger = structuredClone(row); } },
      writeFailureLog: row => appendDailySourceFailure(plan.identity, row, options),
      runSource: () => {
        attempts++;
        windows++;
        clock += resume ? 30000 : 60000;
        if (advances || auditMoved) revision = "b";
        const leg = brain.describeLoadResult({ created: advances && windows === 1 ? 1 : 0, complete: false, more_history: true,
          gmail_run_id: syncId(day, windows), gmail_unreadable_count: 4, gmail_budget_state: budgetOnly ? (advances && windows === 1 ? "progress" : "pending") : undefined });
        return { more_history: true, entries: [{ key: "gmail", ...leg }] };
      },
    }), options);
    assert.equal(receipts.at(-1), daily);
    assert.equal(daily.sources.length, 1);
    const schedule = { ...native, ...dailyObservationStatus(plan, native, {}, true, options) };
    assert.equal(schedule.source_issues.length, 1);
    const lastGood = iso(start - 86400000);
    const run = { run_id: syncId(day, windows), started_at: iso(started), finished_at: iso(clock), metrics_version: 1,
      walk_complete: false, provider_check_complete: false, docs_failed: 0, docs_refused: 2, outcome: "failed" };
    const row = { name: "gmail", kind: "gmail", freshness: { state: "broken", reason_code: "INGEST_FAILED" },
      receipt: { status: "error", last_successful_run_at: lastGood, latest_run: run } };
    const project = (s = schedule, r = row, asOf = iso(clock)) => brain.dailyFreshnessRows(plan, { as_of: asOf, sources: [r] }, s)[0];
    return { daily: daily.sources[0], project, row, run, schedule, lastGood, attempts };
  };
}

test("a measured budget continuation is progress without certifying a successful check", async t => {
  const f = await fixture(t)();
  const result = f.project();
  assert.equal(f.attempts, 1);
  assert.equal(f.schedule.source_issues[0].issue_code, "GMAIL_CONTINUATION");
  assert.equal(result.owner_status.tier, "catching_up");
  assert.equal(result.current_state, "catching_up");
  assert.equal(result.last_run_outcome, "partial");
  assert.equal(result.last_progress_at, f.run.finished_at);
  assert.equal(result.receipt_run_outcome, "failed");
  assert.equal(f.daily.progress.reason_code, "progress");
  assert.equal(f.daily.freshness_advanced, false);
  assert.equal(result.last_successful_run_at, f.lastGood);
  assert.equal(result.last_check_at, null);
  assert.equal(result.docs_refused, 2);
});

test("three attempted unchanged checkpoints with old unreadable items still stall", async t => {
  const next = fixture(t);
  for (let day = 0; day < SOURCE_STALL_LIMIT; day++) {
    const f = await next({ advances: false, day });
    assert.equal(f.attempts, day + 1);
    assert.equal(f.project().owner_status.tier, "needs_you");
    assert.equal(f.daily.progress.no_progress_count, day + 1);
    if (day + 1 === SOURCE_STALL_LIMIT) {
      assert.equal(f.daily.reason_code, "source_progress_stalled");
      assert.ok(f.daily.progress.next_retry_at > Date.parse(f.run.finished_at));
      assert.ok(f.schedule.owner_attention.length);
    }
  }
});

test("only the matching clean attempt on a working schedule can change the status", async t => {
  const f = await fixture(t)();
  assert.equal(f.schedule.source_issues[0].gmail_run_id, f.run.run_id);
  const oldShape = { ...f.schedule, source_issues: [{ source: "gmail", issue_code: "GMAIL_CONTINUATION" }] };
  const changedRun = patch => ({ ...f.row, receipt: { ...f.row.receipt, latest_run: { ...f.run, ...patch } } });
  for (const result of [f.project(oldShape), f.project({ ...f.schedule, enabled: false }),
    f.project(f.schedule, changedRun({ run_id: "sync_" + "2".repeat(32) })),
    f.project(f.schedule, changedRun({ docs_failed: 1 })),
    f.project(f.schedule, { ...f.row, freshness: { state: "broken", reason_code: "AUTH_EXPIRED" } }),
    f.project(f.schedule, f.row, iso(start + 3 * 86400000))]) {
    assert.equal(result.source, "gmail");
    assert.equal(result.owner_status.tier, "needs_you");
    assert.equal(result.last_run_outcome, "failed");
  }
});

test("checkpoint movement alone cannot excuse a separate failure", async t => {
  const f = await fixture(t)({ budgetOnly: false });
  assert.equal(f.attempts, 1);
  assert.equal(f.daily.progress.last_progress_at, Date.parse(f.run.finished_at));
  assert.equal(f.project().owner_status.tier, "needs_you");
  assert.equal(f.project().last_run_outcome, "failed");
});

test("a resumed window counts earlier settled work in the same scheduled run", async t => {
  const f = await fixture(t)({ resume: true });
  assert.equal(f.attempts, 2);
  assert.equal(f.daily.windows_completed, 2);
  assert.equal(f.daily.progress.reason_code, "progress");
  assert.equal(f.schedule.source_issues[0].gmail_run_id, syncId(0, 2));
  assert.equal(f.project().current_state, "catching_up");
});

test("checkpoint bookkeeping cannot reset three empty baseline attempts", async t => {
  const next = fixture(t);
  for (let day = 0; day < SOURCE_STALL_LIMIT; day++) {
    const f = await next({ advances: false, auditMoved: true, day });
    assert.equal(f.attempts, day + 1);
    assert.equal(f.daily.progress.no_progress_count, day + 1);
    assert.equal(f.project().owner_status.tier, "needs_you");
    if (day + 1 === SOURCE_STALL_LIMIT) assert.equal(f.daily.reason_code, "source_progress_stalled");
  }
});

test("a daily stall remains actionable even with yesterday's successful run", async t => {
  const next = fixture(t);
  let f;
  for (let day = 0; day < SOURCE_STALL_LIMIT; day++) f = await next({ advances: false, day });
  assert.equal(f.attempts, SOURCE_STALL_LIMIT);
  assert.equal(f.daily.reason_code, "source_progress_stalled");
  const display = ownerSourceStatus({ ...f.daily, kind: "gmail", last_good_run_at: f.run.started_at },
    { now: Date.parse(f.run.finished_at), scheduled: true });
  assert.equal(display.tier, "needs_you");
});

test("a third stationary run stays actionable even if the raw finish says ready and partial", async t => {
  const next = fixture(t);
  let f;
  for (let day = 0; day < SOURCE_STALL_LIMIT; day++) f = await next({ advances: false, day });
  assert.equal(f.attempts, SOURCE_STALL_LIMIT);
  assert.equal(f.daily.progress.reason_code, "stalled");
  const row = { ...f.row, freshness: { state: "ok" }, receipt: { ...f.row.receipt, status: "ready",
    last_successful_run_at: f.run.finished_at, latest_run: { ...f.run, outcome: "partial" } } };
  const status = f.project(f.schedule, row);
  assert.equal(status.owner_status.tier, "needs_you");
  assert.equal(status.current_state, "broken");
  assert.equal(status.last_run_outcome, "partial");
  assert.equal(status.last_progress_at, undefined);
});

test("Gmail counts settled items, committed pages and newly verified parts", () => {
  const state = { history_id: "first", gmail_batch_window: { ids: ["a", "b"], remaining_ids: ["a", "b"], completed_batches: 0 },
    gmail_progress_recheck: { verified: {}, after: null } };
  const advanced = brain.trackGmailWindowProgress(state);
  const proof = { cursorCommitted: false, proofAdvanced: false };
  state.gmail_progress_recheck.after = "bookkeeping";
  assert.equal(advanced(state, proof), false);
  state.history_id = "second";
  assert.equal(advanced(state, proof), false);
  assert.equal(advanced(state, { ...proof, cursorCommitted: true }), true);
  state.gmail_progress_recheck.verified.a = "fixture";
  assert.equal(advanced(state, proof), false);
  assert.equal(advanced(state, { ...proof, proofAdvanced: true }), true);
  checkpointGmailBatch(state, ["gmail:a"], "gmail", () => iso(start));
  assert.deepEqual(state.gmail_batch_window.remaining_ids, ["b"]);
  assert.equal(advanced(state, proof), true);
  const replay = brain.trackGmailWindowProgress(state);
  checkpointGmailBatch(state, ["gmail:a"], "gmail", () => iso(start + 1000));
  assert.equal(state.gmail_batch_window.completed_batches, 2);
  assert.equal(replay(state, proof), false);
});

test("accepted work in a ready, incomplete Gmail window cannot cover the daily slot", async t => {
  const f = await fixture(t)();
  const run = { ...f.run, outcome: "partial" };
  const row = { ...f.row, freshness: { state: "ok" }, receipt: { status: "ready",
    last_successful_run_at: run.finished_at, latest_run: run } };
  const result = f.project(f.schedule, row);
  assert.equal(f.attempts, 1);
  assert.equal(result.owner_status.tier, "catching_up");
  assert.equal(result.receipt_run_outcome, "partial");
  assert.equal(result.last_progress_at, run.finished_at);
  assert.equal(dailySlotCovered("gmail", { kind: "gmail", state: "ok", ...row.receipt },
    start, Date.parse(run.finished_at)), false);
});

for (const [cause, count, label, pendingFamily = false, unreadableCount = 0] of [
  ["blank_or_quality", 5, "Catching up"],
  ["blank_or_quality", 5, "Catching up", false, 368],
  ["explicit_deletion", 1, "Needs you"],
  ["unknown", 1, "Needs you"],
  ["blank_or_quality", 5, "Needs you", true],
]) {
  test(`budget pause with ${count} retained ${cause} reviews${unreadableCount ? ` and ${unreadableCount} unreadable messages` : ""}${pendingFamily ? " and a pending family" : ""} shows ${label}`, async t => gmailBatchFixture(async f => {
    t.mock.timers.enable({ apis: ["Date"], now: start });
    const product = await createProductFixture();
    t.after(() => product.close());
    const reviews = Object.fromEntries(Array.from({ length: count }, (_, i) => [`gmail:held-${i}`, cause]));
    const state = f.state();
    state.gmail_owner_removals = reviews;
    if (unreadableCount) {
      state.gmail_unreadable = Object.fromEntries(Array.from({ length: unreadableCount }, (_, i) => [`gmail:unreadable-${i}`, true]));
      state.ingest_pending_families = {};
    }
    if (pendingFamily) {
      const uid = "gmail:multipart";
      state.ingest_pending_families = { [uid]: { stateKey: uid, hash: "revision", family: {
        base_doc_uid: uid, keep_doc_uids: [uid, uid + "#part2"], family_kind: "structural",
      } } };
    }
    f.setState(state);
    for (const uid of Object.keys(reviews)) f.stored.add(uid);
    f.options = { ingestNowMs: Date.now };
    const accept = f.respond;
    f.respond = docs => { t.mock.timers.tick(60000); return accept(docs); };
    const options = { home: dirname(f.manifestPath), now: () => new Date(), platform: "darwin", localTimezone: "UTC" };
    const daily = await observeDailyRun(plan.identity, begin => runDailyRefresh({
      plan: { ...plan, manifest_path: f.manifestPath }, now: options.now, scheduledInvocation: true,
      acquireLock: () => ({ assertOwned() {}, release() {} }), beginObservation: begin,
      readFreshness: () => ({}), writeFailureLog: row => appendDailySourceFailure(plan.identity, row, options),
      runSource: async (_source, lease) => {
        const run = await f.once({ only: "gmail" }, { deferGmailRemovals: true,
          allowPartialRefresh: true, ingestDeadlineAt: lease.deadlineAt });
        assert.ifError(run.error);
        return run.result;
      },
    }), options);
    assert.equal(daily.sources[0].reason_code, "gmail_continuation_budget");
    assert.ok(f.calls.length > 0 && f.state().gmail_batch_window.remaining_ids.length > 0);
    assert.deepEqual(f.state().gmail_owner_removals, reviews);
    assert.equal(f.loadLeg.pending_removals, count + Number(pendingFamily));
    for (const uid of Object.keys(reviews)) assert.ok(f.stored.has(uid));
    assert.equal(f.forgotten, 0);
    for (const receipt of f.receipts) {
      const response = await product.post("/api/admin/brain/source-receipt", receipt, { "X-Admin-Key": product.env.ADMIN_KEY });
      assert.equal(response.status, 200);
    }
    const receiptRows = await sourceInventory(product.env, { now: Date.now() });
    const schedule = { ...native, ...dailyObservationStatus(plan, native, {}, true, options) };
    const row = brain.dailyFreshnessRows(plan, { sources: receiptRows.rows, as_of: iso(Date.now()) }, schedule)[0];
    assert.equal(receiptRows.rows[0].receipt.latest_run.outcome, "failed");
    assert.equal(row.owner_status.label, label);
    assert.equal(f.loadLeg.gmail_budget_state, label === "Catching up" ? "progress" : undefined);
    if (unreadableCount) {
      assert.deepEqual(f.state().gmail_unreadable, state.gmail_unreadable);
      assert.equal(f.loadLeg.gmail_unreadable_count, unreadableCount);
      assert.equal(daily.sources[0].gmail_unreadable_count, unreadableCount);
      assert.equal(daily.sources[0].gmail_run_id, f.loadLeg.gmail_run_id);
      const dailyOwner = ownerSourceStatus({ ...daily.sources[0], kind: "gmail" }, { now: Date.now(), scheduled: true });
      assert.equal(dailyOwner.label, label);
      assert.match(dailyOwner.sentence, /368 emails couldn't be read/);
      assert.equal(receiptRows.rows[0].receipt.latest_run.walk_complete, false);
      t.diagnostic(`Daily run — ${dailyOwner.label}: ${dailyOwner.sentence}`);
      t.diagnostic(`Daily status — ${row.owner_status.label}: ${row.owner_status.sentence}`);
    }
  }));
}
