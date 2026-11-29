import assert from "node:assert/strict";
import test from "node:test";
import { encryptAccessReference } from "../src/lib/bank-feed.js";
import {
  completePlaidLink,
  createPlaidLinkToken,
  runPlaidFeedSlice,
} from "../src/lib/plaid-bank-feed.js";
import { discoverPlaidAccountAssignments } from "../src/lib/plaid-account-entities.js";
import { createProductFixture, seedOwnedEntity } from "./product-contract-fixture.mjs";

const itemRef = "synthetic-item";
const accountId = "synthetic-account";
const started = "2026-10-28T12:00:00.000Z";
const repairAt = "2026-10-30T12:00:00.000Z";
const syncAt = "2026-10-30T12:05:00.000Z";

async function setup(t, { status = "connected", healthError = null } = {}) {
  const fixture = await createProductFixture({ env: {
    BANK_FEED_PROVIDER: "plaid",
    BANK_FEED_ENV: "sandbox",
    BANK_FEED_CLIENT_ID: "synthetic-client",
    BANK_FEED_SECRET: "synthetic-secret",
    BANK_FEED_WRAPPING_KEY_V2: `v2.${"A".repeat(43)}`,
  } });
  t.after(() => fixture.close());
  const sealed = await encryptAccessReference(fixture.env, "synthetic-access-reference");
  fixture.raw(
    `INSERT INTO bank_feed_items
      (tenant_id,item_ref,access_ciphertext,access_iv,key_version,environment,status,status_detail,connected_at,cursor)
      VALUES ('primary',?,?,?,?,'sandbox',?,?,?,'saved-cursor')`,
    itemRef, sealed.ciphertext, sealed.iv, sealed.keyVersion, status, status === "connected" ? null : "Synthetic prior failure", started,
  );
  seedOwnedEntity(fixture, "synthetic-entity", "Synthetic entity");
  await discoverPlaidAccountAssignments(fixture.env, {
    itemRef, accounts: [{ providerAccountId: accountId }], at: started,
  });
  fixture.raw("UPDATE plaid_account_entity_assignments SET entity_slug='synthetic-entity',assigned_at=?", started);

  const cursors = [];
  const fetchImpl = async (url, init) => {
    switch (new URL(url).pathname) {
      case "/link/token/create":
        return Response.json({ link_token: "synthetic-link" });
      case "/item/get":
        return Response.json({ item: { item_id: itemRef, error: healthError } });
      case "/accounts/get":
        return Response.json({ accounts: [{
          account_id: accountId, name: "Synthetic checking", type: "depository",
          subtype: "checking", balances: { iso_currency_code: "USD" },
        }] });
      case "/transactions/sync":
        cursors.push(JSON.parse(init.body).cursor);
        return Response.json({
          added: [], modified: [], removed: [], has_more: false,
          next_cursor: "next-cursor", transactions_update_status: "HISTORICAL_UPDATE_COMPLETE",
        });
      default:
        assert.fail("Unexpected provider endpoint");
    }
  };
  return {
    cursors,
    item: () => fixture.first("SELECT status,last_error_at FROM bank_feed_items WHERE item_ref=?", itemRef),
    start: (attempt = 1) => createPlaidLinkToken(fixture.env, {
      url: "https://brain.invalid/app/connect/bank",
      mode: "reauthorise", itemRef, sessionRef: `synthetic-repair-${attempt}`, fetchImpl, now: repairAt,
    }),
    complete: sessionRef => completePlaidLink(fixture.env, { sessionRef, fetchImpl, now: repairAt }),
    sync: () => runPlaidFeedSlice(fixture.env, { fetchImpl, now: syncAt }),
  };
}

test("abandoning Repair leaves a healthy bank connected and eligible for scheduled sync", async t => {
  const bank = await setup(t);
  await bank.start();
  const { status } = bank.item();
  const sync = await bank.sync();
  assert.deepEqual({ status, ran: sync.ran, cursors: bank.cursors }, {
    status: "connected", ran: 1, cursors: ["saved-cursor"],
  });
  assert.equal(sync.items[0].ok, true);
});

test("a confirmed sign-in failure at repair completion marks the item as requiring sign-in", async t => {
  const bank = await setup(t, { healthError: { error_code: "ITEM_LOGIN_REQUIRED" } });
  const link = await bank.start();
  await assert.rejects(bank.complete(link.session_ref), { code: "PLAID_UPDATE_HEALTH_NOT_CONFIRMED" });
  assert.deepEqual({ ...bank.item() }, { status: "reauth_required", last_error_at: repairAt });
});

test("starting Repair preserves an existing sign-in requirement", async t => {
  const bank = await setup(t, { status: "reauth_required" });
  await bank.start();
  assert.equal(bank.item().status, "reauth_required");
});

test("a completed Repair resumes scheduled sync from the saved cursor", async t => {
  const bank = await setup(t, { status: "reauth_required" });
  const link = await bank.start();
  assert.equal((await bank.complete(link.session_ref)).health_verified, true);
  assert.equal(bank.item().status, "connected");
  const sync = await bank.sync();
  assert.equal(sync.ran, 1);
  assert.equal(sync.items[0].ok, true);
  assert.deepEqual(bank.cursors, ["saved-cursor"]);
});

test("starting Repair twice preserves a healthy bank's status", async t => {
  const bank = await setup(t);
  await bank.start(1);
  await bank.start(2);
  assert.equal(bank.item().status, "connected");
});

test("starting Repair preserves a bank's existing error", async t => {
  const bank = await setup(t, { status: "error" });
  await bank.start();
  assert.equal(bank.item().status, "error");
});
