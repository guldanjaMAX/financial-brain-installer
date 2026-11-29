import assert from "node:assert/strict";
import test from "node:test";
import { dailyFreshnessRows } from "../brain.mjs";
import { toEnvelope } from "../connectors/gmail.mjs";
import { runDailyRefresh } from "../operations/daily-refresh-run.mjs";
import { fixture } from "./helpers/gmail-batch-fixture.mjs";
import { createProductFixture } from "../worker/test/product-contract-fixture.mjs";
import { sourceInventory } from "../worker/src/lib/store-d1.js";

test("daily Gmail recovers a 24-day in-progress run with zero failed documents", async t => {
  const product = await createProductFixture();
  t.after(() => product.close());
  await fixture(async f => {
    const now = Date.now();
    const started = new Date(now - 24 * 86400_000).toISOString();
    const post = async receipt => {
      const response = await product.post("/api/admin/brain/source-receipt", receipt, { "X-Admin-Key": product.env.ADMIN_KEY });
      assert.equal(response.status, 200);
    };
    const prior = new Date(Date.parse(started) - 1).toISOString();
    const receiptBase = { source: "gmail", kind: "gmail", metrics_version: 1, docs_failed: 0,
      docs_added: 0, docs_updated: 0, docs_unchanged: 0, docs_refused: 0, files_seen: 0 };
    await post({ ...receiptBase, run_id: "prior", status: "ready", started_at: prior, completed_at: prior,
      docs_added: 1, files_seen: 1, walk_complete: true, provider_check_complete: true });
    await post({ ...receiptBase, run_id: "stalled", status: "indexing", started_at: started });
    const inventory = () => sourceInventory(product.env, { now: Date.now() });
    const plan = { ready: true, enabled: true, identity: { id: "fixture" }, max_runtime_minutes: 1,
      sources: [{ key: "gmail", run_key: "gmail", source_names: ["gmail"], class: "machine-pull", owner: "daily-task", status: "ready" }] };
    // The reported indexing state can be retained from the interrupted run.
    const startedInventory = await sourceInventory(product.env, { now: Date.parse(started) });
    const before = dailyFreshnessRows(plan, { sources: startedInventory.rows })[0];
    assert.equal((await inventory()).rows[0].freshness.hours_indexing, 24 * 24);
    assert.equal(before.current_state, "indexing");
    assert.equal(before.last_run_outcome, "in_progress");
    assert.equal(before.docs_failed, 0);
    assert.equal(before.last_successful_run_at, prior);
    assert.equal((await inventory()).rows[0].receipt.latest_run.started_at, started);
    f.ids = ["new-mail"];
    f.setState({ ...f.state(), gmail_retry: { "gmail:unreadable": true },
      gmail_entry_failures: { "gmail:unreadable": { version: 1, class: "source_read", reason: "synthetic" } } });
    f.providerFetch = () => new Response(JSON.stringify({ labelIds: ["INBOX"] }));
    f.customEnvelope = id => id === "unreadable" ? toEnvelope(async () => "synthetic", id) :
      { version: "revision", envelope: { source_type: "gmail", source_id: id, title: "Synthetic mail",
        content: "Ordinary synthetic correspondence for the next daily refresh." } };
    const daily = await runDailyRefresh({
      plan,
      acquireLock: () => ({ assertOwned() {}, release() {} }),
      runSource: async (_source, lease) => {
        const before = f.receipts.length;
        const run = await f.once({ only: "gmail" }, { deferGmailRemovals: true, allowPartialRefresh: true,
          ingestDeadlineAt: lease.deadlineAt, gmailReadAttempts: lease.gmailReadAttempts });
        for (const receipt of f.receipts.slice(before)) await post(receipt);
        assert.ifError(run.error);
        return run.result;
      },
      readFreshness: async () => ({ gmail: { ...(await inventory()).rows[0].receipt, kind: "gmail" } }),
      writeReceipt() {},
    });
    assert.equal(daily.sources[0].status, "complete", daily.sources[0].reason);
    assert.equal(daily.sources[0].check_verified, true);
    assert.equal(daily.sources[0].gmail_unreadable_count, 1);
    assert.ok(f.stored.has("gmail:new-mail"));
    const after = (await inventory()).rows[0];
    assert.equal(after.receipt.latest_run.outcome, "completed");
    assert.equal(after.receipt.latest_run.started_at, f.receipts.at(-1).started_at);
    assert.equal(after.receipt.last_successful_run_at, f.receipts.at(-1).completed_at);
  });
});
