import test from "node:test";
import assert from "node:assert/strict";
import { createProductFixture, seedOwnedEntity } from "./product-contract-fixture.mjs";
import { claimSimpleFinAccess, assignSimpleFinAccountEntity, runSimpleFinMaintenance } from "../src/lib/simplefin-bank-feed.js";
import { runDailyRefresh } from '../../operations/daily-refresh-run.mjs';
import { reportDailyHealth } from '../../operations/health-causes.mjs';
import { ownerCloudSyncRows } from '../../operations/owner-checklist.mjs';
import { bankHealthMap } from '../src/lib/bank-feed-health.js';
import { runFeedSlice } from "../src/lib/bank-feed.js";

const NOW = "2026-12-01T15:00:00.000Z";
async function fixture(t) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(NOW) });
  const f = await createProductFixture({ env: { BANK_FEED_PROVIDER: "simplefin", BANK_FEED_ENV: "production",
    BANK_FEED_WRAPPING_KEY_V2: ["v2.", "A".repeat(43)].join("") } });
  t.after(() => f.close());
  t.mock.method(globalThis, "fetch", () => assert.fail("ambient network forbidden"));
  seedOwnedEntity(f, "owner-business", "Owner business");
  const access = new URL("https://bridge.invalid/access");
  access.username = "synthetic"; access.password = "synthetic";
  await claimSimpleFinAccess(f.env, { requestId: "cadence-claim-request-0001", now: NOW,
    setupToken: btoa("https://bridge.invalid/claim"), fetchImpl: async () => new Response(access.href) });
  let calls = 0;
  const fetchImpl = async () => { calls++; return Response.json({ errlist: [], accounts: [{ id: "synthetic-account",
    name: "Checking 1234", currency: "USD", balance: "10.00", "balance-date": Date.parse(NOW) / 1000, transactions: [] }] }); };
  await runSimpleFinMaintenance(f.env, { fetchImpl, now: NOW, maxRequestsPerItem: 1 });
  await assignSimpleFinAccountEntity(f.env, { request_id: "cadence-assign-request-0001",
    account_ref: f.first("SELECT account_ref FROM simplefin_account_assignments").account_ref, entity_slug: "owner-business" }, { now: NOW });
  for (let slice = 0; f.first("SELECT backfill_next<=backfill_end AS pending FROM simplefin_connections").pending; slice++) {
    assert.ok(slice < 10, "the real historical green control terminates");
    f.raw("UPDATE simplefin_connections SET next_pull_at=?", NOW);
    assert.equal((await runSimpleFinMaintenance(f.env, { fetchImpl, now: NOW })).items[0].ok, true);
  }
  f.raw("UPDATE simplefin_connections SET next_pull_at=?", NOW);
  calls = 0;
  return { f, fetchImpl, get calls() { return calls; } };
}

test("timer wakes cannot spend a daily SimpleFIN allowance every fifteen minutes", async t => {
  const h = await fixture(t);
  assert.equal((await runSimpleFinMaintenance(h.f.env, { fetchImpl: h.fetchImpl, now: NOW, daily: true, scheduled: true })).ran, 1);
  assert.equal(h.calls, 1, "a real current pull established the cadence boundary");
  const spent = h.f.first("SELECT requests_today FROM simplefin_connections").requests_today;
  const decisionStart = h.f.seen.sql.length;
  for (let wake = 1; wake <= 36; wake++) {
    const now = new Date(Date.parse(NOW) + wake * 15 * 60_000).toISOString();
    assert.equal((await runSimpleFinMaintenance(h.f.env, { fetchImpl: h.fetchImpl, now, daily: true, scheduled: true })).ran, 0);
  }
  assert.ok(h.f.seen.sql.slice(decisionStart).filter(sql => sql.includes("SELECT c.*,i.access_ciphertext")).length >= 36,
    "every timer wake reached the actual eligibility query");
  assert.equal(h.calls, 1);
  assert.equal(h.f.first("SELECT requests_today FROM simplefin_connections").requests_today, spent);
  assert.equal(h.f.first("SELECT last_error_code FROM bank_feed_health").last_error_code, null);
  assert.equal((await runSimpleFinMaintenance(h.f.env, { fetchImpl: h.fetchImpl, now: "2026-12-02T15:00:00.000Z", daily: true, scheduled: true })).ran, 1);
  assert.equal(h.calls, 2, "the next due daily check still reaches SimpleFIN");
});

test("a missing successful check remains eligible with the existing retry cooldown", async t => {
  const h = await fixture(t);
  h.f.raw("DELETE FROM bank_feed_health");
  h.f.raw("UPDATE simplefin_connections SET next_pull_at='2026-12-02T15:00:00.000Z'");
  assert.equal((await runSimpleFinMaintenance(h.f.env, { fetchImpl: h.fetchImpl, now: NOW, daily: true, scheduled: true })).ran, 1);
  assert.equal(h.calls, 1);
  assert.equal(h.f.first("SELECT last_successful_sync_at FROM bank_feed_health").last_successful_sync_at, NOW);
});

test("provider rate limits stay visible and preserve the cursor until the next daily retry", async t => {
  const h = await fixture(t);
  const before = h.f.first("SELECT backfill_next FROM simplefin_connections").backfill_next;
  let attempts = 0;
  const fetchImpl = async request => {
    attempts++;
    assert.equal(request.method, "GET");
    assert.equal(request.redirect, "manual");
    return new Response("private provider error must not be saved", { status: 429 });
  };
  const report = await runSimpleFinMaintenance(h.f.env, { fetchImpl, now: NOW, daily: true, scheduled: true });
  assert.equal(attempts, 1, "the actual provider request reached its rate-limit decision");
  assert.equal(report.items[0].code, "simplefin_rate_limited");
  assert.equal(h.f.first("SELECT last_error_code FROM bank_feed_health").last_error_code, "simplefin_rate_limited");
  const status = h.f.first("SELECT status,status_detail FROM bank_feed_items");
  assert.equal(status.status, "error");
  assert.match(status.status_detail, /request limit.*next daily sync/i);
  assert.doesNotMatch(status.status_detail, /private provider/);
  assert.equal(h.f.first("SELECT backfill_next FROM simplefin_connections").backfill_next, before);
  const health = (await bankHealthMap(h.f.env, NOW)).get(report.items[0].item_ref);
  assert.match(health.last_error_meaning, /rate-limited, retrying later/i);
  assert.match(ownerCloudSyncRows([health.cloud_sync]).join('\n'), /rate-limited, retrying later/i);
  assert.doesNotMatch(ownerCloudSyncRows([health.cloud_sync]).join('\n'), /failed|simplefin_rate_limited/i);
  const publicHealth = await (await h.f.worker.fetch(new Request('https://brain.invalid/health'), h.f.env, {})).json();
  assert.equal(publicHealth.bank_reason, 'rate_limited');
  let wakes = 0; const receipts = [];
  const daily = await runDailyRefresh({
    plan:{ready:true,enabled:true,identity:{id:'v1-rate-limit'},manifest_path:'/synthetic/manifest.json',
      sources:[{key:'bank_feed',enabled:true,class:'server-managed',owner:'worker-cron',status:'skipped'}]},
    scheduledInvocation:true, now:() => new Date(NOW),
    acquireLock:() => ({assertOwned(){},release(){}}),
    readFreshness:async () => ({}),
    runBankFeed:async () => {wakes++;return {complete:false,message:health.status_line};},
    runSource:async () => assert.fail('server-managed bank work must use its bank leg'),
    writeReceipt:receipt => receipts.push(receipt),
  });
  assert.equal(wakes,1, 'the daily bank decision was reached');
  assert.equal(daily.status,'partial');
  assert.equal(daily.sources[0].freshness_advanced,false);
  assert.deepEqual(receipts,[...daily.sources,daily]);
  let posts = 0;
  await reportDailyHealth('/synthetic/manifest.json',{},daily,{reportHealth:async payload => {
    posts++;
    assert.equal((await h.f.post('/api/admin/brain/health-daily',payload,{'X-Admin-Key':h.f.env.ADMIN_KEY})).status,200);
  }});
  assert.equal(posts,1, 'the actual heartbeat reached its writer');
  const after = await (await h.f.worker.fetch(new Request('https://brain.invalid/health'), h.f.env, {})).json();
  assert.equal(after.daily_last_result,'partial');
  const decisionStart = h.f.seen.sql.length;
  assert.equal((await runSimpleFinMaintenance(h.f.env, { fetchImpl, now: "2026-12-01T16:00:00Z", daily: true, scheduled: true })).ran, 0);
  assert.ok(h.f.seen.sql.slice(decisionStart).some(sql => sql.includes("SELECT c.*,i.access_ciphertext")));
  assert.equal(attempts, 1, "timer does not retry before the saved next daily attempt");
  assert.equal((await runSimpleFinMaintenance(h.f.env, { fetchImpl, now: "2026-12-02T15:00:00Z", daily: true, scheduled: true })).ran, 1);
  assert.equal(attempts, 2);
});

test("real Worker timer preserves the explicit daily wake and its cooldown", async t => {
  const h = await fixture(t);
  assert.equal((await runSimpleFinMaintenance(h.f.env, { fetchImpl: h.fetchImpl, now: NOW, daily: true, scheduled: true })).ran, 1);
  assert.equal(h.calls, 1);
  t.mock.method(globalThis, "fetch", h.fetchImpl);
  t.mock.timers.setTime(Date.parse(NOW) + 15 * 60_000);
  const pending = [];
  await h.f.worker.scheduled({ cron: "* * * * *" }, h.f.env, { waitUntil(promise) { pending.push(promise); } });
  assert.ok(pending.length > 0, "the actual scheduled Worker path ran");
  await Promise.all(pending);
  assert.equal(h.calls, 1, "timer ticks do not bypass a healthy daily pull");
  const stamp = "2026-12-01T15:30:00.000Z";
  const decisions = h.f.seen.sql.length;
  const wake = await runFeedSlice(h.f.env, { fetchImpl: h.fetchImpl, now: stamp, daily: true, maxPages: 1 });
  assert.ok(h.f.seen.sql.slice(decisions).some(sql => sql.includes("SELECT c.*,i.access_ciphertext")), "the actual explicit wake eligibility decision ran");
  assert.equal(wake.ran, 1, "the explicit daily wake can prove its current local slot");
  assert.equal(h.calls, 2);
  assert.equal(h.f.first("SELECT last_successful_sync_at FROM bank_feed_health").last_successful_sync_at, stamp);
  assert.equal((await runFeedSlice(h.f.env, { fetchImpl: h.fetchImpl, now: "2026-12-01T15:31:00.000Z", daily: true })).ran, 0);
  assert.equal(h.calls, 2, "the existing attempt cooldown still bounds explicit wakes");
});

test("cloud timer and PC safety-net wake use one ledger, replay once, and apply corrections", async t => {
  const h = await fixture(t);
  let calls = 0, amount = "-1.25";
  t.mock.method(globalThis, "fetch", async request => {
    calls++;
    assert.equal(request.method, "GET");
    assert.equal(request.redirect, "manual");
    const url = new URL(request.url);
    assert.equal(url.pathname, "/access/accounts");
    assert.equal(url.username + url.password, "", "the credentialed URL is never sent as a URL");
    assert.ok(request.headers.get("Authorization")?.startsWith("Basic "));
    assert.ok(Number(url.searchParams.get("start-date")) < Number(url.searchParams.get("end-date")));
    return Response.json({ errlist: [], accounts: [{ id: "synthetic-account", name: "Checking 1234",
      currency: "USD", balance: "10.00", "balance-date": Date.now() / 1000,
      transactions: [{ id: "daily-transaction", posted: Date.parse(NOW) / 1000 - 3600, amount }] }] });
  });
  async function scheduled() {
    const pending = [];
    await h.f.worker.scheduled({ cron: "* * * * *" }, h.f.env, { waitUntil(p) { pending.push(p); } });
    assert.ok(pending.length > 0, "the real scheduled entry dispatched its maintenance pass");
    await Promise.all(pending);
  }
  await scheduled();
  assert.equal(calls, 1);
  const original = h.f.first("SELECT txn_uid,raw_amount_minor FROM fin_transactions WHERE removed_at IS NULL");
  assert.equal(original.raw_amount_minor, -125);
  assert.equal(h.f.first("SELECT last_successful_sync_at FROM bank_feed_health").last_successful_sync_at, NOW);
  t.mock.timers.setTime(Date.parse(NOW) + 30 * 60_000);
  const wake = await h.f.worker.fetch(new Request("https://brain.invalid/api/bank-feed/sync", {
    method: "POST", headers: { "X-Admin-Key": h.f.env.ADMIN_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ daily: true }),
  }), h.f.env, { waitUntil() {} });
  assert.equal(wake.status, 200);
  assert.equal((await wake.json()).ran, 1, "the unchanged PC route reached the shared importer");
  assert.equal(calls, 2);
  assert.equal(h.f.first("SELECT COUNT(*) n FROM fin_transactions WHERE removed_at IS NULL").n, 1);
  assert.deepEqual(h.f.first("SELECT txn_uid,raw_amount_minor FROM fin_transactions WHERE removed_at IS NULL"), original);
  amount = "-1.75";
  t.mock.timers.setTime(Date.parse("2026-12-02T16:00:00Z"));
  await scheduled();
  assert.equal(calls, 3);
  assert.equal(h.f.first("SELECT COUNT(*) n FROM fin_transactions WHERE removed_at IS NULL").n, 1);
  assert.deepEqual({ ...h.f.first("SELECT txn_uid,raw_amount_minor FROM fin_transactions WHERE removed_at IS NULL") },
    { ...original, raw_amount_minor: -175 });
});

for (const [status, state] of [[401, "reauth_required"], [307, "error"], [503, "error"]]) {
  test(`scheduled provider HTTP ${status} stays visible without advancing history`, async t => {
    const h = await fixture(t);
    const cursor = h.f.first("SELECT backfill_next FROM simplefin_connections").backfill_next;
    let calls = 0;
    t.mock.method(globalThis, "fetch", async () => { calls++; return new Response(null, { status }); });
    const pending = [];
    await h.f.worker.scheduled({}, h.f.env, { waitUntil(p) { pending.push(p); } });
    assert.ok(pending.length > 0);
    await Promise.all(pending);
    assert.equal(calls, 1, "the scheduled provider decision was reached");
    assert.equal(h.f.first("SELECT status FROM bank_feed_items").status, state);
    assert.equal(h.f.first("SELECT backfill_next FROM simplefin_connections").backfill_next, cursor);
    assert.equal(h.f.first("SELECT last_error_code FROM bank_feed_health").last_error_code,
      status === 401 ? "simplefin_login_required" : "BANK_SYNC_FAILED");
    assert.equal(h.f.first("SELECT COUNT(*) n FROM fin_transactions").n, 0);
  });
}
