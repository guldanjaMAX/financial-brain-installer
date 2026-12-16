import assert from "node:assert/strict";
import test from "node:test";
import { runDailyRefresh } from "../operations/daily-refresh-run.mjs";
import { gmailFailureMessage } from "../operations/gmail-failure.mjs";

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
