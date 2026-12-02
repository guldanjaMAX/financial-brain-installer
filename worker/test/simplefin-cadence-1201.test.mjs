import test from "node:test";
import assert from "node:assert/strict";
import { createProductFixture, seedOwnedEntity } from "./product-contract-fixture.mjs";
import { claimSimpleFinAccess, assignSimpleFinAccountEntity, runSimpleFinMaintenance } from "../src/lib/simplefin-bank-feed.js";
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
