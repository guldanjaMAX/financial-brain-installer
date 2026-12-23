import assert from "node:assert/strict";
import test from "node:test";
import { runDailyRefresh } from "../operations/daily-refresh-run.mjs";
import { gmailFailureMessage } from "../operations/gmail-failure.mjs";

import { openGmailBatchWindow } from "../operations/gmail-batch-window.mjs";
import { fixture, storeReadableGmail } from "./helpers/gmail-batch-fixture.mjs";
import { createProductFixture } from "../worker/test/product-contract-fixture.mjs";
import { sourceInventory } from "../worker/src/lib/store-d1.js";

const origin = Date.parse("2026-01-01T12:00:00.000Z");
const plan = { ready: true, enabled: true, identity: { id: "fixture-daily" }, max_runtime_minutes: 1,
  sources: [{ key: "gmail", run_key: "gmail", source_names: ["gmail"],
    class: "machine-pull", owner: "daily-task", status: "ready" }] };

async function daily({ pages = 3, elapsedPerPage = 0 } = {}) {
  let elapsed = 0; let calls = 0; let freshnessReads = 0;
  const receipts = [];
  const result = await runDailyRefresh({ plan,
    now: () => new Date(origin + elapsed),
    acquireLock: () => ({ assertOwned() {}, release() {} }),
    runSource: async () => {
      calls++; elapsed += elapsedPerPage;
      return { loaded: 1, more_history: calls < pages,
        entries: [{ key: "gmail", status: calls < pages ? "partial" : "loaded" }] };
    },
    readFreshness: async () => {
      freshnessReads++;
      return { gmail: { last_successful_run_at: new Date(origin - (freshnessReads === 1 ? 1000 : 0)).toISOString() } };
    },
    writeReceipt: receipt => receipts.push(receipt),
  });
  return { calls, receipts, result };
}

test("GMAIL-05: daily entry drains a multi-page backlog", async () => {
  const f = await daily();
  assert.equal(f.calls, 3, "all three nonempty continuation decisions reached");
  assert.equal(f.result.status, "complete");
  assert.equal(f.result.sources[0].freshness_advanced, true);
});

test("GMAIL-05: budget expiry saves a continuation and defines the next attempt", async () => {
  const f = await daily({ pages: 5, elapsedPerPage: 40000 });
  assert.equal(f.calls, 2, "budget reached after two bounded source windows");
  const receipt = f.result.sources[0];
  assert.equal(receipt.status, "deferred");
  assert.equal(receipt.more_history, true);
  assert.equal(receipt.freshness_advanced, false);
  assert.equal(receipt.retry_policy, "next_scheduled_daily_run");
  const control = await daily({ pages: 1 });
  assert.equal(control.result.status, "complete");
});

async function backloggedDaily(keys, minutes = 45, saved = null) {
  const start = Date.parse("2026-12-15T16:00:00Z");
  let clock = start;
  const calls = [], turns = [];
  const sources = keys.map(key => ({ ...plan.sources[0], key, run_key: key,
    source_names: [key === "google_drive" ? "drive" : key] }));
  const result = await runDailyRefresh({
    plan: { ...plan, max_runtime_minutes: minutes, sources },
    now: () => new Date(clock), lockNow: () => 0,
    acquireLock: () => ({ assertOwned() {}, release() {} }),
    turnStore: { read: () => saved, write: state => turns.push(structuredClone(state)) },
    readFreshness: () => ({}),
    readCheckpoint({ key }) {
      const done = calls.filter(call => call.key === key && call.work > 0).length;
      return { phase: "history", queued_work: 100 - done,
        checkpoint_revision: "sha256:" + done.toString(16).padStart(64, "0") };
    },
    runSource({ run_key: key }, { deadlineAt }) {
      // Both loaders have more pages than fit. Each window respects the supplied deadline.
      const windowMs = key === "gmail" || key === "google_drive" ? 8 * 60_000 : Infinity;
      const work = Math.min(windowMs, deadlineAt - clock);
      calls.push({ key, work, deadline: (deadlineAt - start) / 60_000 });
      clock += work;
      return { status: "partial", more_history: work > 0,
        entries: [key === "gmail" ? { key, gmail_budget_state: "progress" } : { key }] };
    },
  });
  return { calls, turns, result, elapsed: clock - start };
}

test("Drive yields to Gmail in the same daily run, including after a saved turn reversal", async () => {
  const keys = ["google_drive", "gmail"];
  const first = await backloggedDaily(keys);
  assert.ok(first.calls.filter(call => call.key === "google_drive").length > 1, "Drive continued its backlog");
  assert.equal(first.result.sources[1].reason_code, "gmail_continuation_budget");
  const reversed = await backloggedDaily(keys, 45, first.turns[0]);
  for (const [run, earlier, later] of [[first, ...keys], [reversed, "gmail", "google_drive"]]) {
    assert.deepEqual(run.calls.map(call => call.key), [...Array(5).fill(earlier), later]);
    assert.deepEqual(run.calls.map(call => call.deadline), [40, 40, 40, 40, 40, 45]);
    assert.equal(run.calls.at(-1).work, 5 * 60_000);
    assert.equal(run.elapsed, 45 * 60_000);
    assert.equal(run.turns.length, 2);
    assert.ok(run.result.sources.every(row => row.more_history && !row.freshness_advanced &&
      row.progress.reason_code === "progress"));
  }
});

test("busy sources before, between or after Drive and Gmail leave both time to work", async () => {
  for (const keys of [
    ["google_drive", "gmail", "calendar"], ["google_drive", "calendar", "gmail"],
    ["calendar", "gmail", "upload", "google_drive"], ["calendar", "google_drive", "upload", "gmail"],
  ]) {
    const { calls, elapsed } = await backloggedDaily(keys);
    assert.deepEqual([...new Set(calls.map(call => call.key))], keys);
    for (const key of ["gmail", "google_drive"]) {
      assert.ok(calls.find(call => call.key === key).work >= 5 * 60_000, key);
    }
    assert.equal(elapsed, 45 * 60_000);
  }
});

test("Drive splits a short slot with Gmail and keeps its full deadline without Gmail", async () => {
  const short = await backloggedDaily(["google_drive", "gmail"], 1);
  assert.deepEqual(short.calls.map(call => call.work), [30_000, 30_000]);
  const alone = await backloggedDaily(["google_drive"]);
  assert.equal(alone.calls.length, 6);
  assert.equal(alone.elapsed, 45 * 60_000);
});

const marker = "SYNTHETIC_PRIVATE_DETAIL";
for (const [kind, fields, expected] of [
  ["provider", { operationClass: "gmail_message_read", providerStatus: 403, status: 500 }, /reading a message \(HTTP 403\)/],
  ["batch", { operationClass: "gmail_ingest_batch", status: 413 }, /sending a batch to the Brain \(HTTP 413\)/],
  ["timeout", { transport: "timeout" }, /request timed out/],
  ["checkpoint", { ingestStateWriteFailed: true }, /saving local progress/],
]) {
  test(`Gmail identifies the ${kind} failure without printing exception data`, () => {
    const error = Object.assign(new Error(marker), fields, { providerReason: marker });
    const line = gmailFailureMessage(error);
    assert.match(line, /Gmail refresh did not finish.*Code: INGEST_FAILED/);
    assert.ok(!line.includes(marker));
    assert.match(line, expected);
  });
}

test("Gmail accepts neither arbitrary labels nor malformed HTTP statuses", () => {
  const fallback = gmailFailureMessage(new Error(marker));
  assert.match(fallback, /Code: INGEST_FAILED/);
  assert.ok(!fallback.includes(marker));
  for (const operationClass of [marker, "constructor", "__proto__"]) {
    for (const status of [399, 600, 403.5, "401", marker]) {
      assert.equal(gmailFailureMessage({ operationClass, status, message: marker }), fallback);
    }
  }
  assert.match(gmailFailureMessage({ message: "saved Gmail batch window is invalid; the history cursor was kept" }),
    /repair the saved work/);
});

// Scheduled recent work and the independent history checkpoint.
const start = Date.parse("2026-12-17T16:20:00Z");
const source = key => ({ key, run_key: key, source_names: [key === "google_drive" ? "drive" : key],
  class: "machine-pull", owner: "daily-task", status: "ready" });
const scheduled = (sources, manifest_path) => ({
  plan: { ready: true, enabled: true, identity: { id: "fixture" }, max_runtime_minutes: 45, manifest_path, sources },
  scheduledInvocation: true, acquireLock: () => ({ assertOwned() {}, release() {} }),
});

test("scheduled Drive and Gmail split the time left after reserving another source", async () => {
  for (const pair of [["google_drive", "gmail"], ["gmail", "google_drive"]]) {
    let clock = start;
    const calls = [];
    await runDailyRefresh({ ...scheduled([...pair, "upload"].map(source)),
      now: () => new Date(clock), readFreshness: () => ({}),
      runSource({ key }, { deadlineAt }) {
        calls.push([key, (deadlineAt - clock) / 60_000]);
        clock = deadlineAt;
        return { more_history: true, entries: [{ key }] };
      } });
    assert.deepEqual(calls.map(([key]) => key), [...pair, "upload"]);
    assert.deepEqual(calls.map(([, minutes]) => minutes), [20, 20, 5]);
  }
});

for (const mode of ["verified", "wrong receipt", "invalid count", "refusal"]) {
  test("daily reads new mail ahead of a parked bootstrap window, " + mode, async t => {
    const product = await createProductFixture();
    t.after(() => product.close());
    t.mock.timers.enable({ apis: ["Date"], now: start });
    await fixture(async f => {
      const state = f.state();
      const policy = state.gmail_policy_fingerprint;
      state.gmail_recovery = { version: 1, policy_fingerprint: policy, anchor_history_id: "anchor",
        page_token: "saved", pages_completed: 3, complete: false };
      state.gmail_unreadable = { "gmail:held": true };
      openGmailBatchWindow(state, { ids: ["older"], deletedIds: [], mode: "bootstrap",
        historyId: "anchor", hasMore: true,
        recovery: { ...state.gmail_recovery, page_token: "next", pages_completed: 4 } }, policy);
      f.setState(state);
      const calls = [];
      f.messagePage = (_, options) => {
        calls.push(options.pageToken);
        return options.pageToken ? { ids: [], nextPageToken: null } : { ids: ["arrival"], nextPageToken: "other" };
      };
      if (mode === "refusal") {
        const accept = f.respond;
        f.respond = docs => docs[0].source_id === "arrival"
          ? Response.json({ results: [{ source_id: "arrival", status: "refused", chunks: 0 }] })
          : accept(docs);
      }
      const inventory = async () => (await sourceInventory(product.env, { now: Date.now() })).rows[0]?.receipt;
      const snapshots = [];
      const result = await runDailyRefresh({
        ...scheduled([source("gmail")], f.manifestPath),
        now: () => new Date(),
        readFreshness: async () => {
          const row = await inventory();
          if (row && mode === "wrong receipt") row.latest_run.run_id = "sync_" + "0".repeat(32);
          if (row && mode === "invalid count") row.latest_run.docs_added = "1";
          return { gmail: { ...row, kind: "gmail" } };
        },
        runSource: async (_, lease) => {
          const before = f.receipts.length;
          f.options = { dailyRecent: lease.dailyRecent };
          const run = await f.once({ only: "gmail" }, { allowPartialRefresh: true, deferGmailRemovals: true,
            ingestDeadlineAt: lease.deadlineAt, gmailReadAttempts: lease.gmailReadAttempts });
          assert.ifError(run.error);
          snapshots.push(run.state);
          for (const receipt of f.receipts.slice(before)) {
            if (receipt.completed_at) for (const id of f.stored) storeReadableGmail(product, id.slice(6));
            const reply = await product.post("/api/admin/brain/source-receipt", receipt, { "X-Admin-Key": product.env.ADMIN_KEY });
            assert.equal(reply.status, 200);
          }
          t.mock.timers.setTime(snapshots.length === 1 ? start + 1000 : lease.deadlineAt);
          return run.result;
        },
      });
      assert.ok(f.calls.length, "the actual batch writer ran");
      assert.equal(f.calls[0][0], "arrival");
      assert.deepEqual(calls, [null, "other"]);
      assert.deepEqual(snapshots[0].gmail_batch_window, state.gmail_batch_window);
      assert.deepEqual(snapshots[0].gmail_recovery, state.gmail_recovery);
      assert.deepEqual(f.reads, ["arrival", "older"]);
      assert.equal(f.state().gmail_recovery.page_token, "next");
      assert.equal(f.state().history_id, "prior");
      assert.equal(f.forgotten, 0);
      const row = result.sources[0];
      assert.equal(row.status, "deferred");
      assert.equal(row.gmail_unreadable_count, 1);
      assert.equal(row.more_history, true);
      assert.equal(row.freshness_advanced, mode === "verified");
      assert.notEqual(row.check_verified, true);
      assert.equal(f.receipts[1].docs_refused, Number(mode === "refusal"));
      assert.equal(f.stored.has("gmail:arrival"), mode !== "refusal");
      if (mode === "refusal") {
        assert.ok(f.state().gmail_refusals?.["gmail:arrival"]);
        assert.equal(f.state().gmail_sweep_pending.blocked, true);
      }
      for (const receipt of f.receipts.filter(r => r.completed_at)) {
        assert.equal(receipt.walk_complete, false);
        assert.equal(receipt.complete_sweep, false);
        assert.equal(receipt.provider_check_complete, false);
      }
    });
  });
}

test("an intervening busy source cannot consume the second provider's share", async () => {
  let clock = start;
  const calls = [];
  await runDailyRefresh({ ...scheduled(["google_drive", "upload", "gmail"].map(source)),
    now: () => new Date(clock), readFreshness: () => ({}),
    runSource({ key }, { deadlineAt }) {
      calls.push([key, (deadlineAt - clock) / 60_000]);
      clock = deadlineAt;
      return { more_history: true, entries: [{ key }] };
    } });
  assert.equal(calls.length, 3);
  assert.deepEqual(calls, [["google_drive", 20], ["upload", 5], ["gmail", 20]]);
});

test("an interrupted recent pass resumes unseen mail even after the newest page changes", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: start });
  await fixture(async f => {
    f.options = { dailyRecent: true, ingestDeadlineAt: start + 60_000 };
    f.messagePage = (_, { pageToken }) => pageToken ? { ids: [], nextPageToken: null } : { ids: ["one", "two"], nextPageToken: "more" };
    const respond = f.respond;
    f.respond = docs => {
      t.mock.timers.setTime(start + 31_000);
      return respond(docs);
    };
    const first = await f.once();
    assert.ifError(first.error);
    assert.deepEqual(f.calls, [["one"]]);
    assert.equal(first.state.history_id, "prior");
    assert.equal(first.result.recent_run_id, undefined);
    f.respond = respond;
    f.messagePage = () => ({ ids: ["three", "one"], nextPageToken: "more" });
    const second = await f.once();
    assert.ifError(second.error);
    assert.deepEqual(f.calls, [["one"], ["three"], ["two"]]);
    assert.equal(second.state.history_id, "prior");
    assert.equal(second.state.gmail_recent_window, undefined);
  });
});
