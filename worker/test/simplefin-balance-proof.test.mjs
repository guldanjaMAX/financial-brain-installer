import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createProductFixture, seedOwnedEntity } from "./product-contract-fixture.mjs";
import { assignSimpleFinAccountEntity, claimSimpleFinAccess, runSimpleFinMaintenance } from "../src/lib/simplefin-bank-feed.js";
import { queryMoney } from "../src/lib/money-query.js";

const dates = ["2026-09-20", "2026-09-21", "2026-09-22", "2026-09-23", "2026-09-24", "2026-09-25"];
const stamp = day => day + "T12:00:00.000Z";
const epoch = day => Date.parse(stamp(day)) / 1000;
const postings = dates.map((day, i) => ({
  id: "fixture-posting-" + i, posted: epoch(day), amount: "-1.00", description: "Office supply purchase",
}));

async function setup(t) {
  const fixture = await createProductFixture({ env: {
    BANK_FEED_PROVIDER: "simplefin", BANK_FEED_ENV: "production",
    BANK_FEED_WRAPPING_KEY_V2: "v2." + randomBytes(32).toString("base64url"),
  } });
  t.after(() => fixture.close());
  seedOwnedEntity(fixture, "owner-business", "Owner business");
  const access = new URL("https://bridge.invalid/feed");
  access.username = randomBytes(8).toString("hex");
  access.password = randomBytes(8).toString("hex");
  const claim = await claimSimpleFinAccess(fixture.env, {
    requestId: "balance-proof-claim-0001", now: stamp(dates[0]),
    setupToken: btoa("https://bridge.invalid/claim"), fetchImpl: async () => new Response(access.href),
  });
  assert.equal(claim.status, 201);
  fixture.raw("UPDATE simplefin_connections SET backfill_start=?, backfill_next=?, backfill_end='2026-09-19'",
    dates[0], dates[0]);

  async function pull(day, balance, omit = null) {
    const result = await runSimpleFinMaintenance(fixture.env, {
      now: stamp(day), maxRequestsPerItem: 1,
      fetchImpl: async request => {
        const url = new URL(request.url);
        const start = Number(url.searchParams.get("start-date"));
        const end = Number(url.searchParams.get("end-date"));
        return Response.json({ accounts: [{
          id: "fixture-checking", name: "Checking", currency: "USD", balance,
          "balance-date": epoch(day),
          transactions: postings.filter(row => row.id !== omit && row.posted >= start && row.posted < end),
        }] });
      },
    });
    assert.equal(result.ran, 1);
    assert.equal(result.items[0].ok, true, result.items[0].code);
    if (day === dates[0]) {
      await assignSimpleFinAccountEntity(fixture.env, {
        request_id: "balance-proof-assign-0001",
        account_ref: fixture.first("SELECT account_ref FROM simplefin_account_assignments").account_ref,
        entity_slug: "owner-business",
      }, { now: stamp(day) });
    }
    assert.equal(fixture.first("SELECT count(*) AS n FROM simplefin_sync_windows WHERE state<>'promoted'").n, 0);
    assert.equal(fixture.first("SELECT as_of_date FROM fin_balance_snapshots ORDER BY as_of_date DESC LIMIT 1").as_of_date, day);
  }

  const coverage = () => fixture.first("SELECT coverage_status,covered_from,covered_to,basis_note FROM fin_account_coverage WHERE superseded_by_id IS NULL");
  const query = (from, through, today = through) => queryMoney(fixture.env, {
    sql: `SELECT COUNT(*) AS postings, SUM(amount_minor) AS figure FROM txn WHERE posted_on BETWEEN '${from}' AND '${through}'`,
    from, through,
  }, { now: () => Date.parse(stamp(today)) });
  return { fixture, pull, coverage, query };
}

async function agree(context, count = 3) {
  for (let i = 0; i < count; i++) await context.pull(dates[i], (99 - i) + ".00");
}

test("R1 three agreeing signed positions retain reconciliation without certifying gross history", async t => {
  const context = await setup(t);
  await agree(context);
  const answer = await context.query(dates[1], dates[2]);
  const coverage = context.coverage();
  assert.equal(coverage.coverage_status, "partial");
  assert.equal(coverage.covered_from, dates[1]);
  assert.equal(coverage.covered_to, dates[2]);
  assert.deepEqual(answer.rows.map(row => ({ ...row })), [{ postings: 2, figure: 200 }]);
  assert.match(answer.confidence_text, /without confirmed complete coverage/);
  assert.match(coverage.basis_note, /reconcile.*gross history.*unknown/);
  assert.ok(answer.confidence.percent < 90);
});

test("R2 a removed posting makes the newest balance disagree with the prior three", async t => {
  const context = await setup(t);
  await agree(context);
  await context.pull(dates[3], "96.00", postings[3].id);
  const answer = await context.query(dates[1], dates[3]);
  const coverage = context.coverage();
  assert.equal(coverage.coverage_status, "partial");
  assert.match(coverage.basis_note, /2026-09-20.*2026-09-21.*2026-09-22.*2026-09-23/);
  assert.deepEqual(answer.rows.map(row => ({ ...row })), [{ postings: 2, figure: 200 }]);
  assert.match(answer.confidence_text, /without confirmed complete coverage/);
});

test("R3 two agreeing balance days leave coverage partial", async t => {
  const context = await setup(t);
  await agree(context, 2);
  const answer = await context.query(dates[0], dates[1]);
  assert.equal(context.coverage().coverage_status, "partial");
  assert.match(answer.confidence_text, /without confirmed complete coverage/);
});

test("R4 an earlier period keeps the base figure, row count and confidence floor", async t => {
  const context = await setup(t);
  await agree(context);
  const answer = await context.query(dates[0], dates[2]);
  assert.deepEqual(answer.rows.map(row => ({ ...row })), [{ postings: 3, figure: 300 }]);
  assert.match(answer.confidence_text, /without confirmed complete coverage/);
  // The same fixture scores 60 on the untouched base with all three postings.
  assert.ok(answer.confidence.score >= 60, answer.confidence_text);
});

test("a disagreement breaks the proof even when every posting is present", async t => {
  const context = await setup(t);
  for (const [i, balance] of ["99.00", "97.00", "97.00", "96.00"].entries()) {
    await context.pull(dates[i], balance);
  }
  const answer = await context.query(dates[0], dates[3]);
  assert.deepEqual(answer.rows.map(row => ({ ...row })), [{ postings: 4, figure: 400 }]);
  assert.equal(context.coverage().coverage_status, "partial");
  assert.match(answer.confidence_text, /without confirmed complete coverage/);
});

test("three agreeing observations retain the earlier disagreement without certifying gross history", async t => {
  const context = await setup(t);
  for (const [i, balance] of ["99.00", "97.00", "97.00", "96.00", "95.00"].entries()) {
    await context.pull(dates[i], balance);
  }
  const coverage = context.coverage();
  assert.equal(coverage.coverage_status, "partial");
  assert.equal(coverage.covered_from, dates[3]);
  assert.match(coverage.basis_note, /disagree/);
  assert.equal(coverage.covered_to, dates[4]);
});

test("the disagreement note lists the three most recent disagreeing days and counts the rest", async t => {
  const context = await setup(t);
  await agree(context, 5);
  await context.pull(dates[5], "93.00");
  const coverage = context.coverage();
  assert.equal(coverage.coverage_status, "partial");
  assert.match(coverage.basis_note, /on 2026-09-22, 2026-09-23, 2026-09-24 and 2 earlier days disagree.*as of 2026-09-25/);
});

test("matching balances cannot certify across disconnected listing islands", async t => {
  const context = await setup(t);
  await agree(context, 2);
  context.fixture.raw("UPDATE simplefin_connections SET backfill_next='2026-09-25',backfill_end='2026-09-27'");
  await context.pull("2026-09-27", "98.00");
  const answer = await context.query(dates[1], "2026-09-27");
  assert.equal(context.coverage().coverage_status, "partial");
  assert.match(answer.confidence_text, /without confirmed complete coverage/);
});
