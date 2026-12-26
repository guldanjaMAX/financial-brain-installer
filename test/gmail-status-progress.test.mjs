import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import * as brain from "../brain.mjs";
import { dailySlotCovered } from "../operations/daily-catchup.mjs";
import { runDailyRefresh } from "../operations/daily-refresh-run.mjs";
import { appendDailySourceFailure, dailyEntryIdentity, dailyObservationStatus, observeDailyRun } from "../operations/daily-refresh-observation.mjs";
import { ownerSourceStatus } from "../worker/src/lib/owner-source-status.js";
import { checkpointGmailBatch } from "../operations/gmail-batch-window.mjs";
import { SOURCE_STALL_LIMIT } from "../operations/source-progress-policy.mjs";

import { fixture as gmailBatchFixture, storeReadableGmail } from "./helpers/gmail-batch-fixture.mjs";
import { read as readGmail } from "./helpers/gmail-attachment-fixtures.mjs";
import { createProductFixture } from "../worker/test/product-contract-fixture.mjs";
import { collectHelpBundle, projectHelpBundle } from "../help-bundle-data.mjs";
import { recordUnreadInput } from "../ingest/unread-inputs.mjs";
import { coverageGapReport, freshnessReport, sourceInventory } from "../worker/src/lib/store-d1.js";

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
    return { daily: daily.sources[0], project, row, run, schedule, lastGood, attempts, options };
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

for (const [cause, count, pause, pendingFamily = false, unreadableCount = 0] of [
  ["blank_or_quality", 5, true],
  ["blank_or_quality", 5, true, false, 368],
  ["explicit_deletion", 1, false],
  ["unknown", 1, false],
  ["blank_or_quality", 5, false, true],
]) {
  test(`budget pause with ${count} retained ${cause} reviews${unreadableCount ? ` and ${unreadableCount} unreadable messages` : ""}${pendingFamily ? " and a pending family" : ""} ${pause ? "says that the time was up" : "does not blame the time"}`, async t => gmailBatchFixture(async f => {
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
    assert.equal(row.owner_status.label, "Catching up", row.owner_status.sentence);
    assert.equal(/The time for this update was up\.$/.test(row.owner_status.sentence), pause, row.owner_status.sentence);
    assert.equal(f.loadLeg.gmail_budget_state, pause ? "progress" : undefined);
    if (unreadableCount) {
      assert.deepEqual(f.state().gmail_unreadable, state.gmail_unreadable);
      assert.equal(f.loadLeg.gmail_unreadable_count, unreadableCount);
      assert.equal(daily.sources[0].gmail_unreadable_count, unreadableCount);
      assert.equal(daily.sources[0].gmail_run_id, f.loadLeg.gmail_run_id);
      const dailyOwner = ownerSourceStatus({ ...daily.sources[0], kind: "gmail" }, { now: Date.now(), scheduled: true });
      assert.equal(dailyOwner.label, "Catching up");
      assert.match(dailyOwner.sentence, /368 emails couldn't be read/);
      assert.equal(receiptRows.rows[0].receipt.latest_run.walk_complete, false);
      t.diagnostic(`Daily run — ${dailyOwner.label}: ${dailyOwner.sentence}`);
      t.diagnostic(`Daily status — ${row.owner_status.label}: ${row.owner_status.sentence}`);
    }
  }));
}

const attachments = count => ({ version: 1, count, reasons: { attachment: count }, review: count, retrying: 0 });

test("a failed daily start preserves only the matching Gmail checkpoint", async t => {
  const f = await fixture(t)();
  assert.equal(f.attempts, 1);
  const run = { ...f.run, unread_inputs: attachments(100) };
  const row = { ...f.row, receipt: { ...f.row.receipt, latest_run: run } };
  const before = f.project(f.schedule, row);
  assert.equal(before.current_state, "catching_up");
  assert.match(before.daily_attention, /Bounded Gmail progress was saved/);
  const now = start + 12 * 3600000;
  const options = { ...f.options, now: () => new Date(now) };
  const manifest_path = join(options.home, "fixture.json");
  const status = (current = plan) => ({ ...native, ...dailyObservationStatus(current, native, { known: true, exit_code: 1 }, true, options) });
  await assert.rejects(observeDailyRun(dailyEntryIdentity(manifest_path), async () => { throw new Error("entry"); }, options), /entry/);
  const entry = status({ ...plan, manifest_path });
  assert.equal(entry.last_result, "failed");
  assert.equal(entry.last_run_at, iso(now));
  assert.deepEqual(f.project(entry, row, iso(now)), before);
  await assert.rejects(observeDailyRun(plan.identity, async () => { throw new Error("startup"); }, options), /startup/);
  const failed = status();
  assert.equal(failed.last_result, "failed");
  assert.equal(failed.last_run_at, iso(now));
  assert.equal(failed.last_error_line, "Daily process exited with code 1.");
  assert.equal(failed.source_issues, undefined);
  const after = f.project(failed, row, iso(now));
  assert.deepEqual(after, before);
  for (const result of [
    f.project(failed, { ...row, receipt: { ...row.receipt, latest_run: { ...run, run_id: syncId(0, 3) } } }, iso(now)),
    f.project(failed, { ...row, last_failure: { http_status: 400 } }, iso(now)),
    f.project(failed, row, iso(now + 86400000)),
    f.project({ ...failed, enabled: false }, row, iso(now)),
  ]) {
    assert.equal(result.source, "gmail");
    assert.equal(result.current_state, "broken");
    assert.equal(result.last_run_outcome, "failed");
    assert.equal(result.daily_attention, undefined);
  }
  await observeDailyRun(plan.identity, async () => {
    appendDailySourceFailure(plan.identity, { source: "gmail", observed_at: iso(now),
      issue_code: "AUTH_EXPIRED", detail: "Reconnect" }, options);
    return { status: "failed" };
  }, options);
  const newer = status();
  assert.equal(newer.source_issues[0].issue_code, "AUTH_EXPIRED");
  assert.equal(f.project(newer, row, iso(now)).current_state, "broken");
});

test("only settled attachments can accompany the matching daily checkpoint", async t => {
  const f = await fixture(t)();
  assert.equal(f.daily.progress.reason_code, "progress");
  const project = (unread_inputs, patch = {}, schedule = f.schedule) => f.project(schedule, {
    ...f.row, ...patch, receipt: { ...f.row.receipt, latest_run: { ...f.run, unread_inputs } },
  });
  const saved = attachments(100);
  for (const unread of [{ ...saved, count: 99 }, { ...saved, review: 99, retrying: 1 },
    { ...saved, reasons: { attachment: 99, timeout: 1 } }]) {
    assert.equal(project(unread).owner_status.tier, "needs_you");
  }
  assert.equal(project(saved, {}, { ...f.schedule, source_issues: [] }).owner_status.tier, "needs_you");
  assert.equal(project(saved, { last_failure: { http_status: 400 } }).owner_status.tier, "needs_you");
  const row = project(saved);
  assert.equal(row.owner_status.tier, "catching_up");
  assert.equal(row.current_state, "catching_up");
  assert.equal(row.last_successful_run_at, f.lastGood);
  assert.equal(row.last_check_at, null);
  assert.equal(row.docs_refused, 2);
  assert.deepEqual(row.unread_inputs, saved);
});

test("a load and the refresh status leave the number of unread attachments to the status page", async t => {
  const f = await fixture(t)();
  // The load counts emails, with every mail report of an older version. The page counts attachments. Two numbers for one thing only confuse.
  const unread = { version: 1, count: 8060, reasons: { unsupported: 3, attachment: 8057 }, review: 8060, retrying: 0 };
  const load = unread_inputs => brain.describeLoadResult({ created: 2, complete: true, gmail_run_id: syncId(0, 1), unread_inputs }).text;
  assert.match(load(attachments(8057)), /, Some email attachments could not be read\.$/);
  assert.match(load(unread), /, 3 files could not be fully read: 3 unsupported\. Some email attachments could not be read\.$/);
  assert.doesNotMatch(load(attachments(0)), /could not be read/);
  const view = kinds => {
    const receipt = { ...f.row.receipt, latest_run: { ...f.run, unread_inputs: attachments(8057) }, ...(kinds ? { gmail_set_aside_reasons: { unsupported_attachment: kinds } } : {}) };
    return { waiting: f.project(f.schedule, { ...f.row, receipt }), plain: f.project({ ...f.schedule, source_issues: [] }, { ...f.row, receipt }) };
  };
  for (const kinds of [0, 9312]) for (const [name, row] of Object.entries(view(kinds))) {
    assert.match(row.owner_status.sentence, /\bsome email attachments could not be read\b/i, name);
    assert.doesNotMatch(row.owner_status.sentence, /\d{3}/, name);
    assert.equal(row.unread_inputs.count, 8057, "the exact count stays in the row for a helper");
  }
});

async function postWindow(t, receipts, now = start) {
  const product = await createProductFixture();
  t.after(() => product.close());
  for (const receipt of receipts) {
    const response = await product.post("/api/admin/brain/source-receipt", receipt, { "X-Admin-Key": product.env.ADMIN_KEY });
    assert.equal(response.status, 200);
  }
  storeReadableGmail(product, "example");
  product.raw("UPDATE sources SET expected_refresh_seconds=86400, last_complete_sweep_at=? WHERE name='gmail'", iso(start - 86400000));
  const { rows } = await sourceInventory(product.env, { now });
  assert.equal(rows[0].receipt.latest_run.run_id, receipts.at(-1).run_id);
  const report = await freshnessReport(product.env, { now });
  const coverage = await coverageGapReport(product.env, { now, allowedSources: ["gmail"] });
  assert.equal(coverage.unavailable, false);
  return { inventory: rows[0], health: report.sources[0], gaps: coverage.gaps,
    daily: brain.dailyFreshnessRows(plan, { sources: rows, as_of: iso(now) }, { ...native,
      last_run_at: iso(start - 3600000), source_issues: [{ source: "gmail", issue_code: "GMAIL_CONTINUATION",
        gmail_run_id: syncId(0, 1) }] })[0] };
}

function savedProofs(f) {
  // Seed via the actual writer. One timed read then verifies only the first 50.
  f.ids = Array.from({ length: 105 }, (_, i) => "prior-" + i);
  return f.once();
}

for (const more of [true, false]) test(`strict load and Worker show a moving saved-mail check with omissions, backfill=${more}`,
  t => gmailBatchFixture(async f => {
    t.mock.timers.enable({ apis: ["Date"], now: start });
    const seed = await savedProofs(f);
    assert.ifError(seed.error);
    const state = seed.state;
    recordUnreadInput(state, "gmail:prior-0", "revision", { unread: { reason: "attachment" } }, start);
    const ids = ["older-a", "withheld"];
    if (more) {
      state.gmail_recovery = { version: 1, policy_fingerprint: state.gmail_policy_fingerprint, anchor_history_id: "anchor",
        page_token: "first", pages_completed: 3, review_stored: true, complete: false };
      state.gmail_policy_fingerprint = "prior-policy";
      state.gmail_sweep_pending = { blocked: true };
      state.done["gmail:older-a"] = "legacy";
      f.stored.add("gmail:older-a");
      f.messagePage = (_token, { pageToken }) => pageToken === null ? { ids: [], nextPageToken: "first" }
        : pageToken === "first" ? { ids, nextPageToken: "second" } : { ids: ["older-b", "older-a"], nextPageToken: "third" };
    } else f.ids = ids;
    f.setState(state);
    f.calls.length = f.receipts.length = 0;
    f.content = id => id === "withheld" ? ["sk", "proj", "A7".repeat(20)].join("-") : null;
    let time = 0;
    f.options = { ingestNowMs: () => time, ingestDeadlineAt: 900 };
    f.partProof = (_url, options) => { if ("gmail_previous_cut" in JSON.parse(options.body)) time += 300; };
    const run = await f.once({ only: "gmail" }, {});
    assert.deepEqual(f.calls.flat(), ["older-a"]);
    assert.ok(f.reads.includes("withheld"));
    assert.equal(run.receipt.docs_refused, 1);
    assert.deepEqual(run.receipt.unread_inputs, attachments(1));
    assert.equal(run.state.gmail_progress_recheck.complete, false);
    assert.equal(Object.keys(run.state.gmail_progress_recheck.verified).length, 50);
    if (more) {
      assert.equal(run.state.gmail_recovery.pages_completed, 4);
      assert.equal(run.state.gmail_sweep_pending.blocked, true);
      assert.equal(run.state.history_id, seed.state.history_id);
    }
    const view = await postWindow(t, f.receipts);
    assert.equal(run.receipt.complete_sweep, false);
    assert.equal(run.receipt.walk_complete, false);
    assert.equal(run.receipt.provider_check_complete, false);
    assert.ok(view.gaps.some(gap => gap.reason_code === "unread_inputs"));
    assert.equal(run.receipt.status, "ready");
    assert.ifError(run.error);
    assert.equal(f.loadLeg.refreshSucceeded, false);
    assert.equal(run.result.partial, 1);
    assert.match(run.output, /Catching up/);
    assert.doesNotMatch(run.output, /retry just this one/);
    assert.equal(view.health.owner_status.tier, "catching_up");
    assert.equal(view.inventory.freshness.coverage.live_updates.state, "catching_up");
    assert.equal(view.daily.current_state, "catching_up", "new direct checkpoint has its own proof, independent of yesterday's daily id");
    assert.equal(view.daily.owner_status.tier, "catching_up");
    assert.equal(view.daily.docs_refused, 1);
    assert.deepEqual(view.daily.unread_inputs, attachments(1));
    assert.equal(view.daily.last_run_outcome, "partial");
    assert.equal(view.inventory.receipt.complete_history_through, iso(start - 86400000));
    if (more) {
      time = 0;
      const next = await f.once();
      assert.ifError(next.error);
      assert.equal(next.state.gmail_recovery.pages_completed, 5);
      assert.equal(Object.keys(next.state.gmail_progress_recheck.verified).length, 100);
      assert.deepEqual(f.calls.flat(), ["older-a", "older-b"], "overlapping accepted family uses exact readback, no resend");
      assert.equal(f.forgotten, 0);
    }
  }));

test("a clean unfinished Gmail window cannot borrow an older complete sweep", t => gmailBatchFixture(async f => {
  t.mock.timers.enable({ apis: ["Date"], now: start });
  f.ids = ["accepted"];
  f.hasMore = true;
  const run = await f.once({ only: "gmail" }, {});
  assert.equal(run.receipt.docs_added, 1);
  assert.equal(run.receipt.walk_complete, false);
  const view = await postWindow(t, f.receipts);
  assert.ok(view.gaps.some(gap => gap.type === "history_unproven" || gap.type === "coverage_stale"));
  assert.ifError(run.error);
  assert.equal(view.daily.owner_status.tier, "catching_up");
}));

test("a checked Gmail safety hold stays visible without failing strict load or requesting an identical retry", t => gmailBatchFixture(async f => {
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const state = f.state();
  recordUnreadInput(state, "gmail:prior", "revision", { unread: { reason: "attachment" } }, start);
  f.setState(state);
  f.ids = ["allowed", ...Array.from({ length: 30 }, (_, i) => "held-" + i)];
  f.content = id => id === "allowed" ? null : ["sk", "proj", "A7".repeat(20)].join("-");
  const run = await f.once({ only: "gmail" }, {});
  assert.equal(f.reads.length, 31);
  assert.equal(run.receipt.docs_refused, 30);
  assert.equal(run.receipt.provider_check_complete, true);
  assert.equal(run.receipt.complete_sweep, false);
  assert.deepEqual(f.calls.flat(), ["allowed"]);
  assert.ifError(run.error);
  assert.equal(run.result.partial, 0);
  assert.match(run.output, /30 refused/);
  const view = await postWindow(t, f.receipts);
  assert.equal(view.daily.docs_refused, 30);
  assert.deepEqual(view.daily.unread_inputs, attachments(1));
  assert.equal(view.daily.owner_status.tier, "ok");
  assert.equal(view.health.owner_status.tier, "ok");
  assert.ok(view.gaps.some(gap => gap.reason_code === "unread_inputs"));
}));

test("unsupported attachments found by the backfill never turn Gmail into an unreadable-mail repair", t => gmailBatchFixture(async f => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-03T12:00:00Z") });
  const product = await createProductFixture();
  t.after(() => product.close());
  const headers = { "X-Admin-Key": product.env.ADMIN_KEY };
  const scheduled = await product.post("/api/admin/brain/source-expectation", {
    source: "gmail", kind: "gmail", expected_refresh_seconds: 86400,
  }, headers);
  assert.equal(scheduled.status, 200);
  const ids = Array.from({ length: 44 }, (_, i) => "older-" + i);
  for (const id of ids) storeReadableGmail(product, id);
  const file = { name: "sample.zip", mime: "application/zip", bytes: Buffer.from("PK synthetic") };
  f.options = { ingestNowMs: Date.now, gmailAttachmentBackfillMaxMessages: 10, gmail: {
    GMAIL_ATTACHMENT_POLICY_VERSION: 1,
    messagePolicy: async () => ({allowed:true}),
    currentHistoryId: async () => f.marker,
    listHistory: async () => ({ ids: [], deletedIds: [], historyId: f.marker, hasMore: false }),
    listMessagePage: async () => ({ ids, nextPageToken: null }),
    toEnvelope: async (_token, id, options) => {
      f.reads.push(id);
      return readGmail([file], { id, ...options });
    },
  } };

  const checks = [];
  // Include a quiet check after the queue drains, with an otherwise eligible sweep.
  for (const left of [34, 24, 14, 4, 0, 0]) {
    const before = f.state();
    if (before.gmail_attachment_backfill?.complete) f.setState({ ...before, gmail_sweep_pending: { blocked: false } });
    const { error, state, result, receipt } = await f.once();
    assert.ifError(error);
    assert.equal(state.gmail_attachment_backfill.remaining_ids.length, left);
    assert.equal(state.gmail_attachment_backfill.complete, left === 0);
    assert.deepEqual(receipt.unread_inputs, attachments(ids.length - left));
    assert.equal(receipt.provider_check_complete, true);
    assert.equal(receipt.complete_sweep, false);
    assert.equal((await product.post("/api/admin/brain/source-receipt", receipt, headers)).status, 200);
    const [row] = (await freshnessReport(product.env)).sources;
    checks.push({ unreadable: result.gmail_unreadable_count, tier: row.owner_status.tier, sentence: row.owner_status.sentence });
    t.mock.timers.tick(86400000);
  }
  assert.deepEqual(f.reads, ids);
  const messages = f.state().gmail_attachment_messages;
  for (const id of ids) assert.equal(messages["gmail:" + id].outcomes[0].status, "unsupported");
  assert.equal(f.receipts.at(-1).lane, "sweep");
  assert.deepEqual(checks, [10, 20, 30, 40, 44, 44].map(count => ({
    unreadable: 0, tier: "ok", sentence: `Gmail is up to date. ${count} emails have unread attachments.`,
  })));
}));

test("permanent attachment and credential omissions do not trip the generic item threshold", () => {
  const status = ownerSourceStatus({ kind: "gmail", state: "ok", documents: 10, last_good_run_at: iso(start),
    docs_withheld: 30, withheld_reasons: { credential_detected: 30 },
    gmail_set_aside_count: 40, gmail_set_aside_reasons: { attachment_unreadable: 40 } }, { now: start });
  assert.equal(status.tier, "ok");
  assert.match(status.sentence, /40 emails/);
  assert.match(status.sentence, /30 items/);
});

test("two HTTP 400 proof failures after actual progress cannot use the continuation exit", t => gmailBatchFixture(async f => {
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const seed = await savedProofs(f);
  assert.ifError(seed.error);
  f.hasMore = true;
  f.ids = [];
  for (let i = 1; i <= 2; i++) {
    t.mock.timers.tick(1000);
    let reads = 0;
    f.marker = "moving-" + i;
    f.partProof = () => ++reads === 2 ? Response.json({}, { status: 400 }) : undefined;
    const run = await f.once({ only: "gmail" }, {});
    assert.equal(reads, 2);
    assert.equal(Object.keys(run.state.gmail_progress_recheck.verified).length, 50 * i);
    assert.equal(run.receipt.failure_evidence.http_status, 400);
    assert.equal(run.receipt.status, "error");
    assert.ok(run.error);
    assert.equal(f.loadLeg.gmail_budget_state, undefined);
    const view = await postWindow(t, f.receipts, Date.now());
    assert.equal(view.health.last_failure.http_status, 400);
    assert.equal(view.daily.last_run_outcome, "failed");
    assert.equal(view.daily.last_progress_at, undefined);
    assert.equal(view.daily.last_successful_run_at, iso(start));
    // It tries again by itself, but nothing here excuses it as a pause.
    for (const { tier, sentence } of [view.health.owner_status, view.daily.owner_status]) {
      assert.equal(tier, "catching_up");
      assert.match(sentence, /^Gmail: the last try did not finish\. What came in after .* may not be here yet\. It tries again by itself\.$/);
    }
    assert.equal(view.daily.current_state, i === 1 ? "catching_up" : "broken");
  }
}));

test("a manual continuation has to match the latest Worker receipt, including refusal counts", t => gmailBatchFixture(async f => {
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const state = f.state();
  recordUnreadInput(state, "gmail:retained", "revision", { unread: { reason: "attachment" } }, start);
  f.setState(state);
  f.ids = ["held", "ordinary"];
  f.content = id => id === "held" ? ["sk", "proj", "A7".repeat(20)].join("-") : null;
  f.hasMore = true;
  const run = await f.once();
  assert.ifError(run.error);
  assert.equal(run.receipt.docs_refused, 1);
  assert.equal(run.receipt.docs_added, 1);
  assert.equal(run.receipt.walk_complete, false);
  const view = await postWindow(t, f.receipts);
  assert.equal(view.health.owner_status.tier, "catching_up");
  assert.equal(view.daily.owner_status.tier, "catching_up");
  assert.equal(view.daily.docs_refused, 1);
  const initial = brain.dailyFreshnessRows(plan, { sources: [view.inventory], as_of: iso(start) }, native)[0];
  assert.equal(initial.current_state, "catching_up", "the first manual window can precede the first scheduled run");
  const changed = { ...run.receipt, detail: run.receipt.detail.replace("withheld_for_secrets=1", "withheld_for_secrets=2") };
  assert.notEqual(changed.detail, run.receipt.detail);
  const mismatch = await postWindow(t, [changed]);
  assert.equal(mismatch.health.continuation, undefined);
  assert.equal(mismatch.inventory.freshness.continuation, undefined);

  // A lease handoff can close cleanly without advancing a single item.
  t.mock.timers.tick(1000);
  f.options = { lifecycleYieldRequested: () => true, ingestNowMs: Date.now, ingestDeadlineAt: Date.now() };
  const yielded = await f.once();
  assert.equal(yielded.result.gmail_yielded_to_daily, true);
  assert.equal(yielded.receipt.status, "ready");
  assert.equal(yielded.result.gmail_budget_state, "pending");
  assert.equal(yielded.receipt.docs_added + yielded.receipt.docs_updated + yielded.receipt.docs_unchanged, 0);
  const idle = await postWindow(t, f.receipts, Date.now());
  assert.equal(idle.daily.last_progress_at, undefined);
}));

test("a proof-only window records progress without a recent ingest or new mail", t => gmailBatchFixture(async f => {
  t.mock.timers.enable({ apis: ["Date"], now: start });
  assert.ifError((await savedProofs(f)).error);
  f.receipts.length = 0;
  f.ids = [];
  let clock = 0;
  f.options = { ingestNowMs: () => clock, ingestDeadlineAt: 900 };
  f.partProof = () => { clock += 300; };
  const run = await f.once({ only: "gmail" }, {});
  assert.equal(Object.keys(run.state.gmail_progress_recheck.verified).length, 50);
  assert.equal(run.receipt.docs_added + run.receipt.docs_updated + run.receipt.docs_unchanged, 0);
  const view = await postWindow(t, f.receipts);
  assert.equal(view.health.last_good_run_at, null);
  assert.equal(view.daily.last_successful_run_at, null);
  assert.equal(view.daily.last_check_at, null);
  assert.equal(view.health.owner_status.tier, "catching_up");
  assert.equal(view.daily.owner_status.tier, "catching_up");
  assert.ifError(run.error);
}));

test("Gmail help keeps measured omission counts without copying message data", () => {
  const measured = { kind: "gmail", state: "ok", last_attempt_refused: 42, failed_documents: 0,
    unread_inputs: attachments(7909), gmail_unreadable_count: 587, gmail_set_aside_count: 3, detail: "unwanted" };
  const bundle = collectHelpBundle({ sources: [measured], checks: [], diagnostics: {} }, start);
  const [row] = projectHelpBundle(bundle, start).sources;
  assert.equal(row.refused, 42);
  assert.equal(row.failed, 0);
  assert.equal(row.emails_with_unread_attachments, 7909);
  assert.equal(row.gmail_unreadable_count, 587);
  assert.equal(row.gmail_set_aside_count, 3);
  assert.equal(row.unread_inputs, undefined);
  const invalid = projectHelpBundle({ sources: [{ ...row, emails_with_unread_attachments: "unwanted",
    gmail_unreadable_count: -1, gmail_set_aside_count: 1.5 }, { ...row, kind: "drive" }] }, start);
  assert.equal(invalid.sources.length, 2);
  assert.doesNotMatch(JSON.stringify([bundle, invalid]), /unwanted/);
  for (const source of invalid.sources) {
    assert.equal(source.emails_with_unread_attachments, undefined);
    assert.equal(source.gmail_unreadable_count, undefined);
    assert.equal(source.gmail_set_aside_count, undefined);
  }
});

test("newest mail keeps its read reason and the single saved attachment count", () => {
  const at = iso(start);
  const source = {
    kind: "gmail", source_status: "ready", continuation: "catching_up", finished_at: at,
    gmail_newest_checked_at: at, gmail_set_aside_count: 10,
    gmail_set_aside_reasons: { message_empty: 1, unsupported_attachment: 9 },
    unread_attachments: { count: 2, more: true },
  };
  const result = ownerSourceStatus(source, { now: start, scheduled: true });
  assert.equal(result.tier, "catching_up");
  assert.match(result.sentence, /^Newest mail is current\. Older mail is still being checked\./);
  assert.match(result.sentence, /no text in the email/);
  assert.match(result.sentence, /At least 2 email attachments could not be read/);
  assert.doesNotMatch(result.sentence, /9 unsupported|10 emails/);
  const paused = ownerSourceStatus({ ...source, gmail_storage_wait: true }, { now: start, scheduled: true });
  assert.equal(paused.tier, "needs_you");
  assert.match(paused.sentence, /Older mail is paused/);
  assert.match(paused.sentence, /At least 2 email attachments could not be read/);
});
