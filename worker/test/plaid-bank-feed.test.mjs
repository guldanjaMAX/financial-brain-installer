import test from "node:test";
import assert from "node:assert/strict";
import { createProductFixture, seedCounterparty, seedOwnedEntity } from "./product-contract-fixture.mjs";
import {
  handleBankFeed,
  refreshBankActivityAfterAccountAssignment,
} from "../src/lib/bank-feed.js";
import {
  completePlaidLink,
  createPlaidLinkToken,
  disconnectPlaidItem,
  drainPlaidRevocations,
  handlePlaidWebhook,
  plaidFeedStatus,
  runPlaidFeedSlice,
  syncPlaidItem,
} from "../src/lib/plaid-bank-feed.js";
import { assignPlaidAccountEntity, reassignPlaidAccountEntity } from "../src/lib/plaid-account-entities.js";
import { writeBankActivityDocuments } from "../src/lib/bank-activity-doc.js";
import { withLedgerAnswer } from "../src/lib/ledger-answer.js";
import { queryMoney } from "../src/lib/money-query.js";
import { detectRecurring as ledgerRecurring } from "../src/lib/ledger-analysis.js";
import { detectRecurring as moneyRecurring } from "../src/lib/money-analysis.js";

const encoder = new TextEncoder();
const ambientFetch = globalThis.fetch;
let forbiddenAmbientFetches = 0;

test.before(() => {
  globalThis.fetch = async () => {
    forbiddenAmbientFetches += 1;
    throw new Error("ambient provider fetch is forbidden in this test file");
  };
});

test.after(() => {
  globalThis.fetch = ambientFetch;
  assert.equal(forbiddenAmbientFetches, 0, "no test path reached an ambient provider fetch");
});

function assertReadyPromotion(receipt) {
  // Reusing saved pages commits their data, but only another actual provider
  // read can establish that the delayed snapshot is current.
  assert.equal(receipt.ok, false);
  assert.equal(receipt.partial, true);
  assert.equal(receipt.refresh_pending, true);
  assert.equal(receipt.resumed_promotion, true);
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function base64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function base64UrlJson(value) {
  return base64Url(encoder.encode(JSON.stringify(value)));
}

async function sha256Hex(value) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function signedWebhook(rawBody, issuedAt) {
  const pair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  publicJwk.kid = "fixture-plaid-key";
  const header = base64UrlJson({ alg: "ES256", kid: publicJwk.kid, typ: "JWT" });
  const claims = base64UrlJson({ iat: issuedAt, request_body_sha256: await sha256Hex(rawBody) });
  const input = `${header}.${claims}`;
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    pair.privateKey,
    encoder.encode(input),
  ));
  return { jwt: `${input}.${base64Url(signature)}`, publicJwk };
}

class PlaidSandboxFake {
  constructor() {
    this.calls = new Map();
    this.mutationRaised = false;
    this.exchangeAvailable = true;
    this.exchangeDelayMs = 0;
    this.healthAvailable = true;
    this.historySequence = null;
    this.removeAvailable = false;
    this.publicJwk = null;
  }

  count(path) {
    return this.calls.get(path) || 0;
  }

  async fetch(url, init) {
    const path = new URL(url).pathname;
    this.calls.set(path, this.count(path) + 1);
    const body = JSON.parse(init.body || "{}");
    if (path === "/link/token/create") {
      if (body.access_token) {
        assert.equal(body.access_token, "access-sandbox-secret");
        assert.equal(Object.hasOwn(body, "products"), false);
        assert.equal(Object.hasOwn(body, "transactions"), false);
        assert.equal(Object.hasOwn(body, "webhook"), false);
      } else {
        assert.deepEqual(body.products, ["transactions"]);
        assert.equal(body.webhook, "https://brain.invalid/api/webhooks/plaid");
      }
      return jsonResponse({
        link_token: "link-sandbox-short-lived",
        expiration: "2099-08-30T13:30:00.000Z",
      });
    }
    if (path === "/item/public_token/exchange") {
      assert.equal(body.public_token, "public-sandbox-once");
      if (this.exchangeDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.exchangeDelayMs));
      }
      return this.exchangeAvailable
        ? jsonResponse({ item_id: "item-sandbox-1", access_token: "access-sandbox-secret" })
        : jsonResponse({ error_code: "INTERNAL_SERVER_ERROR" }, 500);
    }
    if (path === "/item/get") {
      assert.equal(body.access_token, "access-sandbox-secret");
      return this.healthAvailable
        ? jsonResponse({ item: { item_id: "item-sandbox-1", error: null } })
        : jsonResponse({ error_code: "ITEM_LOGIN_REQUIRED" }, 401);
    }
    if (path === "/accounts/get") {
      return jsonResponse({ accounts: [{
        account_id: "account-1",
        name: "Sandbox checking",
        official_name: "Sandbox Checking",
        mask: "1234",
        type: "depository",
        subtype: "checking",
        balances: { current: "100.00", available: "88.00", iso_currency_code: "USD" },
      }] });
    }
    if (path === "/transactions/sync") {
      if (Array.isArray(this.historySequence) && this.historySequence.length > 0) {
        const state = this.historySequence.shift();
        return jsonResponse({
          added: [],
          modified: [],
          removed: [],
          next_cursor: `history-${this.count("/transactions/sync")}`,
          has_more: false,
          transactions_update_status: state,
        });
      }
      if (!body.cursor) return jsonResponse({
        added: [{
          transaction_id: "pending-1",
          account_id: "account-1",
          amount: "12.34",
          iso_currency_code: "USD",
          date: "2026-08-28",
          pending: true,
          name: "Pending purchase",
        }],
        modified: [],
        removed: [],
        next_cursor: "page-2",
        has_more: true,
        transactions_update_status: "INITIAL_UPDATE_COMPLETE",
      });
      if (body.cursor === "page-2" && !this.mutationRaised) {
        this.mutationRaised = true;
        return jsonResponse({
          error_type: "TRANSACTIONS_ERROR",
          error_code: "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION",
          error_message: "mutation",
        }, 400);
      }
      if (body.cursor === "page-2") return jsonResponse({
        added: [{
          transaction_id: "posted-1",
          pending_transaction_id: "pending-1",
          account_id: "account-1",
          amount: "12.34",
          iso_currency_code: "USD",
          date: "2026-08-29",
          authorized_date: "2026-08-28",
          pending: false,
          name: "Posted purchase",
          merchant_name: "Sandbox Merchant",
        }],
        modified: [],
        removed: [{ transaction_id: "withdrawn-1" }],
        next_cursor: "complete-1",
        has_more: false,
        transactions_update_status: "HISTORICAL_UPDATE_COMPLETE",
      });
      if (body.cursor === "complete-1") return jsonResponse({
        added: [], modified: [], removed: [], next_cursor: "complete-2", has_more: false,
        transactions_update_status: "HISTORICAL_UPDATE_COMPLETE",
      });
      throw new Error(`unexpected sync cursor ${body.cursor}`);
    }
    if (path === "/webhook_verification_key/get") {
      return jsonResponse({ key: this.publicJwk });
    }
    if (path === "/item/remove") {
      return this.removeAvailable
        ? jsonResponse({ request_id: "removed" })
        : jsonResponse({ error_code: "INTERNAL_SERVER_ERROR" }, 500);
    }
    throw new Error(`unexpected Plaid path ${path}`);
  }
}

class MultiEntityPlaidFake extends PlaidSandboxFake {
  async fetch(url, init) {
    const path = new URL(url).pathname;
    if (path !== "/accounts/get" && path !== "/transactions/sync") {
      return super.fetch(url, init);
    }
    this.calls.set(path, this.count(path) + 1);
    if (path === "/accounts/get") {
      return jsonResponse({ accounts: [
        {
          account_id: "household-account-internal",
          name: "Household checking",
          mask: "1111",
          type: "depository",
          subtype: "checking",
          balances: { current: "1000.00", available: "900.00", iso_currency_code: "USD" },
        },
        {
          account_id: "business-account-internal",
          name: "Business card",
          mask: "2222",
          type: "credit",
          subtype: "credit card",
          balances: { current: "200.00", available: "800.00", iso_currency_code: "USD" },
        },
      ] });
    }
    return jsonResponse({
      added: [
        {
          transaction_id: "household-transaction-internal",
          account_id: "household-account-internal",
          amount: "20.00",
          iso_currency_code: "USD",
          date: "2026-08-30",
          pending: false,
          name: "Household fixture",
        },
        {
          transaction_id: "business-transaction-internal",
          account_id: "business-account-internal",
          amount: "30.00",
          iso_currency_code: "USD",
          date: "2026-08-30",
          pending: false,
          name: "Business fixture",
        },
      ],
      modified: [],
      removed: [],
      next_cursor: "multi-entity-complete",
      has_more: false,
      transactions_update_status: "HISTORICAL_UPDATE_COMPLETE",
    });
  }
}

async function connectAndStagePlaidItem(fixture, provider, stamp, sessionRef) {
  const fetchImpl = provider.fetch.bind(provider);
  const link = await createPlaidLinkToken(fixture.env, {
    url: "https://brain.invalid/app/connect/bank",
    sessionRef,
    fetchImpl,
    now: stamp,
  });
  await completePlaidLink(fixture.env, {
    sessionRef: link.session_ref,
    publicToken: "public-sandbox-once",
    institutionRef: "fixture-institution",
    institutionLabel: "Synthetic Bank",
    accounts: [{ id: "account-1", name: "Synthetic checking", mask: "1234" }],
    fetchImpl,
    now: stamp,
  });
  const staged = await syncPlaidItem(fixture.env, "item-sandbox-1", { fetchImpl, now: stamp });
  assert.equal(staged.status, "assignment_required", "the staged-account decision point must be reached");
  return { fetchImpl, staged };
}

test("disconnecting before account assignment atomically clears the Item staging window", async () => {
  const fixture = await createProductFixture({
    env: {
      BANK_FEED_PROVIDER: "plaid",
      BANK_FEED_ENV: "sandbox",
      BANK_FEED_CLIENT_ID: "fixture-client-id",
      BANK_FEED_SECRET: "fixture-secret",
      BANK_FEED_WRAPPING_KEY_V2: `v2.${"A".repeat(43)}`,
      BRAIN_NAME: "Sandbox Brain",
    },
  });
  const provider = new PlaidSandboxFake();
  provider.removeAvailable = true;
  const stamp = "2026-08-30T13:00:00.000Z";
  try {
    const { fetchImpl } = await connectAndStagePlaidItem(
      fixture, provider, stamp, "disconnect-before-assignment-0001",
    );
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM plaid_sync_windows").n, 1);
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM plaid_sync_stage_accounts").n, 1);
    assert.ok(fixture.first("SELECT COUNT(*) AS n FROM plaid_sync_stage_transactions").n > 0);

    const disconnected = await disconnectPlaidItem(
      fixture.env, "item-sandbox-1", { fetchImpl, now: stamp },
    );
    assert.equal(disconnected.revocation_state, "confirmed");
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM plaid_sync_windows").n, 0);
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM plaid_sync_stage_accounts").n, 0);
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM plaid_sync_stage_transactions").n, 0);
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM fin_transactions").n, 0);
    const replacementFetch = async (url, init) => {
      const response = await fetchImpl(url, init);
      return new URL(url).pathname === "/item/public_token/exchange"
        ? jsonResponse({ item_id: "replacement-item", access_token: "synthetic-replacement-access" })
        : response;
    };
    const link = await createPlaidLinkToken(fixture.env, {
      url: "https://brain.invalid/app/connect/bank", sessionRef: "reconnect-after-disconnect-0001",
      fetchImpl: replacementFetch, now: stamp,
    });
    const replacement = await completePlaidLink(fixture.env, {
      sessionRef: link.session_ref, publicToken: "public-sandbox-once", institutionRef: "fixture-institution",
      accounts: [{ id: "account-1", name: "Synthetic checking", mask: "1234" }],
      fetchImpl: replacementFetch, now: stamp,
    });
    assert.equal(replacement.item_ref, "replacement-item", "the actual connect-stage-disconnect-reconnect journey completes");
    assert.equal(provider.count("/item/public_token/exchange"), 2);
    assert.equal(fixture.first("SELECT removed_at FROM bank_feed_items WHERE item_ref='item-sandbox-1'").removed_at, stamp);
  } finally {
    fixture.close();
  }
});

test("disconnecting after promotion keeps the ledger accounts, balances, and transactions", async () => {
  const fixture = await createProductFixture({
    env: {
      BANK_FEED_PROVIDER: "plaid",
      BANK_FEED_ENV: "sandbox",
      BANK_FEED_CLIENT_ID: "fixture-client-id",
      BANK_FEED_SECRET: "fixture-secret",
      BANK_FEED_WRAPPING_KEY_V2: `v2.${"A".repeat(43)}`,
      BRAIN_NAME: "Sandbox Brain",
    },
  });
  const provider = new PlaidSandboxFake();
  provider.removeAvailable = true;
  const stamp = "2026-08-30T13:00:00.000Z";
  try {
    seedOwnedEntity(fixture, "fixture-company", "Fixture Company");
    const { fetchImpl } = await connectAndStagePlaidItem(
      fixture, provider, stamp, "disconnect-after-promotion-0001",
    );
    const accountRef = fixture.first(
      "SELECT account_ref FROM plaid_account_entity_assignments WHERE item_ref='item-sandbox-1'",
    ).account_ref;
    await assignPlaidAccountEntity(fixture.env, {
      request_id: "disconnect-ledger-assignment-0001",
      account_ref: accountRef,
      entity_slug: "fixture-company",
    }, { now: stamp });
    await syncPlaidItem(fixture.env, "item-sandbox-1", { fetchImpl, now: stamp });
    const before = {
      accounts: fixture.first("SELECT COUNT(*) AS n FROM fin_accounts").n,
      balances: fixture.first("SELECT COUNT(*) AS n FROM fin_balance_snapshots").n,
      transactions: fixture.first("SELECT COUNT(*) AS n FROM fin_transactions").n,
    };
    assert.ok(before.accounts > 0 && before.balances > 0 && before.transactions > 0,
      "the promoted-ledger decision point must be reached");

    const disconnected = await disconnectPlaidItem(
      fixture.env, "item-sandbox-1", { fetchImpl, now: stamp },
    );
    assert.equal(disconnected.revocation_state, "confirmed");
    assert.deepEqual({
      accounts: fixture.first("SELECT COUNT(*) AS n FROM fin_accounts").n,
      balances: fixture.first("SELECT COUNT(*) AS n FROM fin_balance_snapshots").n,
      transactions: fixture.first("SELECT COUNT(*) AS n FROM fin_transactions").n,
    }, before);
    const link = await createPlaidLinkToken(fixture.env, {
      url: "https://brain.invalid/app/connect/bank", sessionRef: "reconnect-promoted-refusal-0001",
      fetchImpl, now: stamp,
    });
    await assert.rejects(completePlaidLink(fixture.env, {
      sessionRef: link.session_ref, publicToken: "public-sandbox-once", institutionRef: "fixture-institution",
      accounts: [{ id: "account-1", name: "Synthetic checking", mask: "1234" }], fetchImpl, now: stamp,
    }), { code: "plaid_reconnect_support_required" });
    assert.equal(provider.count("/item/public_token/exchange"), 1, "retained history refuses before a second exchange");
  } finally {
    fixture.close();
  }
});

test("disconnect cleanup is atomic and stays cleared through an ambiguous revocation retry", async () => {
  const fixture = await createProductFixture({ env: {
    BANK_FEED_PROVIDER: "plaid", BANK_FEED_ENV: "sandbox",
    BANK_FEED_CLIENT_ID: "fixture-client-id", BANK_FEED_SECRET: "fixture-secret",
    BANK_FEED_WRAPPING_KEY_V2: `v2.${"A".repeat(43)}`,
  } });
  const provider = new PlaidSandboxFake();
  const stamp = "2026-08-30T13:00:00.000Z";
  try {
    const { fetchImpl } = await connectAndStagePlaidItem(fixture, provider, stamp, "disconnect-atomic-retry-0001");
    fixture.control.failOn = /DELETE FROM plaid_sync_stage_accounts/;
    await assert.rejects(disconnectPlaidItem(fixture.env, "item-sandbox-1", { fetchImpl, now: stamp }), /fixture database unavailable/);
    assert.ok(fixture.seen.sql.some(sql => /DELETE FROM plaid_sync_stage_accounts/.test(sql)), "cleanup was attempted");
    assert.equal(provider.count("/item/remove"), 0);
    assert.equal(fixture.first("SELECT count(*) AS n FROM plaid_sync_stage_accounts").n, 1);
    assert.ok(fixture.first("SELECT count(*) AS n FROM plaid_sync_stage_transactions").n > 0);
    assert.equal(fixture.first("SELECT count(*) AS n FROM plaid_revocation_outbox").n, 0);
    fixture.control.failOn = null;
    const pending = await disconnectPlaidItem(fixture.env, "item-sandbox-1", { fetchImpl, now: stamp });
    assert.equal(provider.count("/item/remove"), 1, "the provider revocation was attempted");
    assert.equal(pending.outcome_unknown, true);
    assert.equal(fixture.first("SELECT count(*) AS n FROM plaid_sync_stage_accounts").n, 0);
    assert.equal(fixture.first("SELECT count(*) AS n FROM plaid_sync_windows").n, 0);
    assert.equal(fixture.first("SELECT removed_at FROM bank_feed_items").removed_at, null);
    assert.notEqual(fixture.first("SELECT access_ciphertext FROM bank_feed_items").access_ciphertext, "REMOVED0000000000000000");
    provider.removeAvailable = true;
    const confirmed = await drainPlaidRevocations(fixture.env, { fetchImpl, now: "2026-08-30T13:06:00.000Z" });
    assert.equal(confirmed.items[0].confirmed, true);
    assert.equal(provider.count("/item/get"), 1, "unknown revocation checks health before retry");
    assert.equal(provider.count("/item/remove"), 2);
    assert.equal(fixture.first("SELECT count(*) AS n FROM plaid_sync_stage_transactions").n, 0);
  } finally { fixture.close(); }
});

test("bank connect navigation accepts the owner cookie while every API still requires the app header", async () => {
  const fixture = await createProductFixture({
    env: {
      BANK_FEED_PROVIDER: "plaid",
      BANK_FEED_ENV: "sandbox",
      BANK_FEED_CLIENT_ID: "fixture-client-id",
      BANK_FEED_SECRET: "fixture-secret",
      BANK_FEED_WRAPPING_KEY_V2: `v2.${"A".repeat(43)}`,
      BRAIN_NAME: "Sandbox Brain",
    },
  });
  try {
    const ownerHeaders = await fixture.ownerHeaders();
    const navigationHeaders = { Cookie: ownerHeaders.Cookie };
    const pageUrl = new URL("https://brain.invalid/app/connect/bank");
    const page = await handleBankFeed(fixture.env, new Request(pageUrl, {
      headers: navigationHeaders,
    }), pageUrl, pageUrl.pathname, {});
    assert.equal(page.status, 200);
    assert.match(page.headers.get("cache-control"), /private, no-store/);
    assert.equal(page.headers.get("x-frame-options"), "DENY");
    assert.match(page.headers.get("content-security-policy"), /frame-ancestors 'none'/);
    const html = await page.text();
    assert.match(html, /X-Brain-App/);
    assert.match(html, /STEP 2 of 3 · Whose accounts are these\?/);

    const accountsUrl = new URL("https://brain.invalid/api/bank-feed/accounts");
    const cookieOnlyApi = await handleBankFeed(fixture.env, new Request(accountsUrl, {
      headers: navigationHeaders,
    }), accountsUrl, accountsUrl.pathname, {});
    assert.equal(cookieOnlyApi.status, 401);
    assert.equal((await cookieOnlyApi.json()).code, "session_required");

    const authenticatedApi = await handleBankFeed(fixture.env, new Request(accountsUrl, {
      headers: ownerHeaders,
    }), accountsUrl, accountsUrl.pathname, {});
    assert.equal(authenticatedApi.status, 200);
    assert.deepEqual((await authenticatedApi.json()).accounts, []);

    const scopedHeaders = await fixture.ownerHeaders({ grantId: "grant-fixture" });
    const scopedPage = await handleBankFeed(fixture.env, new Request(pageUrl, {
      headers: { Cookie: scopedHeaders.Cookie },
    }), pageUrl, pageUrl.pathname, {});
    assert.equal(scopedPage.status, 403);
    assert.match(await scopedPage.text(), /Only the owner/);
  } finally {
    fixture.close();
  }
});

test("the final owner account assignment immediately resumes the staged Plaid import", async () => {
  const fixture = await createProductFixture({
    env: {
      BANK_FEED_PROVIDER: "plaid",
      BANK_FEED_ENV: "sandbox",
      BANK_FEED_CLIENT_ID: "fixture-client-id",
      BANK_FEED_SECRET: "fixture-secret",
      BANK_FEED_WRAPPING_KEY_V2: `v2.${"A".repeat(43)}`,
      BRAIN_NAME: "Sandbox Brain",
    },
  });
  const provider = new PlaidSandboxFake();
  const fetchImpl = provider.fetch.bind(provider);
  const stamp = "2026-08-30T13:00:00.000Z";
  try {
    seedOwnedEntity(fixture, "fixture-company", "Fixture Company");
    const link = await createPlaidLinkToken(fixture.env, {
      url: "https://brain.invalid/app/connect/bank",
      sessionRef: "assignment-resume-link-0001",
      fetchImpl,
      now: stamp,
    });
    await completePlaidLink(fixture.env, {
      sessionRef: link.session_ref,
      publicToken: "public-sandbox-once",
      institutionLabel: "Fixture Bank",
      fetchImpl,
      now: stamp,
    });
    const staged = await runPlaidFeedSlice(fixture.env, { maxItems: 1, fetchImpl, now: stamp });
    assert.equal(staged.items[0].status, "assignment_required");
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM fin_transactions").n, 0);
    const accountRef = fixture.first(
      "SELECT account_ref FROM plaid_account_entity_assignments WHERE item_ref='item-sandbox-1'",
    ).account_ref;
    const ownerHeaders = await fixture.ownerHeaders();
    const assignUrl = new URL("https://brain.invalid/api/bank-feed/accounts/assign");
    const assignmentBody = {
      request_id: "assignment-resume-request-0001",
      account_ref: accountRef,
      entity_slug: "fixture-company",
    };
    const background = [];
    const response = await handleBankFeed(fixture.env, new Request(assignUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...ownerHeaders },
      body: JSON.stringify(assignmentBody),
    }), assignUrl, assignUrl.pathname, {
      bankFeedFetchImpl: fetchImpl,
      waitUntil(promise) { background.push(Promise.resolve(promise)); },
    });
    assert.equal(response.status, 201);
    assert.equal(background.length, 1);
    const replayBackground = [];
    const replay = await handleBankFeed(fixture.env, new Request(assignUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...ownerHeaders },
      body: JSON.stringify(assignmentBody),
    }), assignUrl, assignUrl.pathname, {
      bankFeedFetchImpl: fetchImpl,
      waitUntil(promise) { replayBackground.push(Promise.resolve(promise)); },
    });
    assert.equal(replay.status, 200);
    assert.equal((await replay.json()).replayed, true);
    assert.equal(replayBackground.length, 0);
    await Promise.all(background);
    assert.equal(fixture.first("SELECT cursor FROM bank_feed_items WHERE item_ref='item-sandbox-1'").cursor, "complete-1");
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM fin_transactions").n, 2);
    assert.equal(fixture.first(
      "SELECT entity_slug FROM fin_accounts WHERE external_ref='account-1'",
    ).entity_slug, "fixture-company");
    assert.equal(fixture.first("SELECT institution FROM fin_accounts WHERE external_ref='account-1'").institution, "Fixture Bank");
    fixture.raw("UPDATE bank_feed_items SET institution_label='Updated Fixture Bank'");
    await syncPlaidItem(fixture.env, "item-sandbox-1", { fetchImpl, now: "2026-08-31T13:00:00.000Z" });
    assert.equal(fixture.first("SELECT institution FROM fin_accounts WHERE external_ref='account-1'").institution, "Updated Fixture Bank");
  } finally {
    fixture.close();
  }
});

test("Plaid webhook streaming stops at the byte limit and preserves the exact signed body bytes", async () => {
  const fixture = await createProductFixture({
    env: {
      BANK_FEED_PROVIDER: "plaid",
      BANK_FEED_ENV: "sandbox",
      BANK_FEED_CLIENT_ID: "fixture-client-id",
      BANK_FEED_SECRET: "fixture-secret",
      BANK_FEED_WRAPPING_KEY_V2: `v2.${"A".repeat(43)}`,
      BRAIN_NAME: "Sandbox Brain",
    },
  });
  const provider = new PlaidSandboxFake();
  const fetchImpl = provider.fetch.bind(provider);
  const stamp = "2026-08-30T13:00:00.000Z";
  try {
    let produced = 0;
    let cancelled = false;
    const oversizedStream = new ReadableStream({
      pull(controller) {
        produced += 1;
        if (produced > 20) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(64 * 1024));
      },
      cancel() { cancelled = true; },
    });
    const oversized = await handlePlaidWebhook(fixture.env, new Request(
      "https://brain.invalid/api/webhooks/plaid",
      { method: "POST", body: oversizedStream, duplex: "half" },
    ), { fetchImpl, now: stamp });
    assert.equal(oversized.status, 413);
    assert.equal(await oversized.text(), "payload too large");
    assert.equal(cancelled, true, "the reader must cancel the remainder of an oversized stream");
    assert.ok(produced < 10, "the handler must not consume the complete unbounded stream");
    assert.equal(provider.count("/webhook_verification_key/get"), 0);
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM plaid_webhook_events").n, 0);

    const rawBody = JSON.stringify({
      webhook_type: "TRANSACTIONS",
      webhook_code: "SYNC_UPDATES_AVAILABLE",
      exact_fixture_text: "Café",
    });
    const issuedAt = Math.floor(Date.parse(stamp) / 1000);
    const signed = await signedWebhook(rawBody, issuedAt);
    signed.publicJwk.expired_at = issuedAt + 60;
    provider.publicJwk = signed.publicJwk;
    const bodyBytes = encoder.encode(rawBody);
    const multibyteStart = bodyBytes.indexOf(0xc3);
    assert.ok(multibyteStart > 0, "fixture must contain a split UTF-8 sequence");
    const chunks = [
      bodyBytes.slice(0, multibyteStart + 1),
      bodyBytes.slice(multibyteStart + 1),
    ];
    const exactStream = new ReadableStream({
      pull(controller) {
        const chunk = chunks.shift();
        if (chunk) controller.enqueue(chunk);
        else controller.close();
      },
    });
    const accepted = await handlePlaidWebhook(fixture.env, new Request(
      "https://brain.invalid/api/webhooks/plaid",
      {
        method: "POST",
        headers: { "Plaid-Verification": signed.jwt, "Content-Type": "application/json" },
        body: exactStream,
        duplex: "half",
      },
    ), { fetchImpl, now: stamp });
    assert.equal(accepted.status, 200);
    assert.equal(await accepted.text(), "accepted");
    assert.equal(fixture.first("SELECT body_sha256 FROM plaid_webhook_events").body_sha256,
      await sha256Hex(rawBody));
    assert.equal(provider.count("/webhook_verification_key/get"), 1);
  } finally {
    fixture.close();
  }
});

test("Plaid durable runtime closes response-loss, sync, webhook, fallback, and revocation boundaries", async () => {
  const fixture = await createProductFixture({
    env: {
      BANK_FEED_PROVIDER: "plaid",
      BANK_FEED_ENV: "sandbox",
      BANK_FEED_CLIENT_ID: "fixture-client-id",
      BANK_FEED_SECRET: "fixture-secret",
      BANK_FEED_WRAPPING_KEY_V2: `v2.${"A".repeat(43)}`,
      BANK_FEED_ENTITY: "primary",
      BANK_FEED_RECONCILE_MINUTES: "360",
      BRAIN_NAME: "Sandbox Brain",
    },
  });
  const provider = new PlaidSandboxFake();
  const fetchImpl = provider.fetch.bind(provider);
  const stamp = "2026-08-30T13:00:00.000Z";
  try {
    seedOwnedEntity(fixture, "fixture-company", "Fixture Company");
    const ownerHeaders = await fixture.ownerHeaders();
    const linkUrl = new URL("https://brain.invalid/api/bank-feed/link-token");
    const linkRoute = (body) => handleBankFeed(fixture.env, new Request(linkUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...ownerHeaders },
      body: JSON.stringify(body),
    }), linkUrl, linkUrl.pathname, { bankFeedFetchImpl: fetchImpl });
    const missingIdentity = await linkRoute({ mode: "connect" });
    assert.equal(missingIdentity.status, 400);
    assert.equal((await missingIdentity.json()).code, "plaid_link_request_id_required");
    assert.equal(provider.count("/link/token/create"), 0);

    // Ignore the first HTTP body to model the provider and D1 commit succeeding
    // while the browser loses the response. The same client identity must replay
    // the exact Link token without a second provider creation.
    const firstLinkResponse = await linkRoute({ request_id: "link-route-retry-0001", mode: "connect" });
    assert.equal(firstLinkResponse.status, 200);
    const firstLink = await firstLinkResponse.json();
    const replayedLinkResponse = await linkRoute({ request_id: "link-route-retry-0001", mode: "connect" });
    assert.equal(replayedLinkResponse.status, 200);
    const replayedLink = await replayedLinkResponse.json();
    assert.equal(firstLink.link_token, replayedLink.link_token);
    assert.equal(replayedLink.replayed, true);
    assert.equal(provider.count("/link/token/create"), 1);
    assert.equal(fixture.first("SELECT link_ciphertext LIKE '%link-sandbox%' AS leaked FROM plaid_link_operations").leaked, 0);

    const exchange = await completePlaidLink(fixture.env, {
      sessionRef: firstLink.session_ref,
      publicToken: "public-sandbox-once",
      institutionRef: "ins_fixture",
      institutionLabel: "Sandbox Bank",
      fetchImpl,
      now: stamp,
    });
    const replayedExchange = await completePlaidLink(fixture.env, {
      sessionRef: firstLink.session_ref,
      publicToken: "public-sandbox-once",
      fetchImpl,
      now: stamp,
    });
    assert.equal(exchange.item_ref, "item-sandbox-1");
    assert.deepEqual(replayedExchange, exchange);
    assert.equal(provider.count("/item/public_token/exchange"), 1);
    assert.equal(fixture.first("SELECT access_ciphertext LIKE '%access-sandbox%' AS leaked FROM bank_feed_items").leaked, 0);

    const ciphertextBeforeUpdate = fixture.first(
      "SELECT access_ciphertext FROM bank_feed_items WHERE item_ref='item-sandbox-1'",
    ).access_ciphertext;
    await createPlaidLinkToken(fixture.env, {
      url: "https://brain.invalid/app/connect/bank",
      mode: "reauthorise",
      itemRef: "item-sandbox-1",
      sessionRef: "session-update-request-1",
      fetchImpl,
      now: stamp,
    });
    provider.healthAvailable = false;
    await assert.rejects(completePlaidLink(fixture.env, {
      sessionRef: "session-update-request-1",
      publicToken: "ignored-update-public-token",
      fetchImpl,
      now: stamp,
    }));
    assert.equal(fixture.first(
      "SELECT status FROM bank_feed_items WHERE item_ref='item-sandbox-1'",
    ).status, "reauth_required");
    assert.equal(fixture.first(
      "SELECT state FROM plaid_link_operations WHERE session_ref='session-update-request-1'",
    ).state, "link_completed");
    provider.healthAvailable = true;
    const updateReceipt = await completePlaidLink(fixture.env, {
      sessionRef: "session-update-request-1",
      publicToken: "ignored-update-public-token",
      fetchImpl,
      now: stamp,
    });
    assert.equal(updateReceipt.exchanged, false);
    assert.equal(updateReceipt.health_verified, true);
    assert.equal(updateReceipt.verified_at, stamp, "the page can distinguish checks before and after sign-in");
    assert.equal(provider.count("/item/get"), 2);
    assert.equal(provider.count("/item/public_token/exchange"), 1);
    assert.equal(fixture.first(
      "SELECT access_ciphertext FROM bank_feed_items WHERE item_ref='item-sandbox-1'",
    ).access_ciphertext, ciphertextBeforeUpdate);

    const unassigned = await syncPlaidItem(fixture.env, "item-sandbox-1", { fetchImpl, now: stamp });
    assert.equal(unassigned.ok, false);
    assert.equal(unassigned.status, "assignment_required");
    assert.equal(unassigned.cursor_advanced, false);
    assert.equal(fixture.first("SELECT cursor FROM bank_feed_items WHERE item_ref='item-sandbox-1'").cursor, null);
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM fin_transactions").n, 0);

    assert.equal(fixture.first("SELECT state FROM plaid_sync_windows WHERE item_ref='item-sandbox-1'").state, "ready");
    const accountRef = fixture.first(
      "SELECT account_ref FROM plaid_account_entity_assignments WHERE item_ref='item-sandbox-1'",
    ).account_ref;

    const statusUrl = new URL("https://brain.invalid/api/bank-feed/accounts");
    const statusResponse = await handleBankFeed(fixture.env, new Request(statusUrl, {
      headers: ownerHeaders,
    }), statusUrl, statusUrl.pathname, {});
    assert.equal(statusResponse.status, 200);
    const ownerStatus = await statusResponse.json();
    assert.equal(ownerStatus.state, "assignment_required");
    assert.equal(ownerStatus.accounts[0].account_ref, accountRef);
    assert.equal(ownerStatus.accounts[0].assignment.state, "assignment_required");
    assert.match(ownerStatus.accounts[0].masked_identifier, /ending 1234/);
    assert.equal(JSON.stringify(ownerStatus).includes("item-sandbox-1"), false);
    assert.equal(JSON.stringify(ownerStatus).includes("account-1"), false);

    const assignUrl = new URL("https://brain.invalid/api/bank-feed/accounts/assign");
    const assign = (body, headers = ownerHeaders) => handleBankFeed(fixture.env, new Request(assignUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    }), assignUrl, assignUrl.pathname, {});
    const noAdminFallback = await assign({
      request_id: "assign-account-request-0001",
      account_ref: accountRef,
      entity_slug: "fixture-company",
    }, { "X-Admin-Key": fixture.env.ADMIN_KEY });
    assert.equal(noAdminFallback.status, 401);
    const assignment = await assign({
      request_id: "assign-account-request-0001",
      account_ref: accountRef,
      entity_slug: "fixture-company",
    });
    assert.equal(assignment.status, 201);
    assert.equal((await assignment.json()).changed, true);
    const assignmentReplay = await assign({
      request_id: "assign-account-request-0001",
      account_ref: accountRef,
      entity_slug: "fixture-company",
    });
    assert.equal(assignmentReplay.status, 200);
    assert.equal((await assignmentReplay.json()).replayed, true);
    assert.equal(fixture.first(
      "SELECT COUNT(*) AS n FROM owner_activity_events WHERE event_type='bank_account_entity_assigned'",
    ).n, 1);

    fixture.control.failOn = /UPDATE bank_feed_items SET cursor=/;
    const interrupted = await syncPlaidItem(fixture.env, "item-sandbox-1", { fetchImpl, now: stamp });
    assert.equal(interrupted.ok, false);
    assert.equal(fixture.first("SELECT cursor FROM bank_feed_items WHERE item_ref='item-sandbox-1'").cursor, null);
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM fin_transactions").n, 0);
    assert.equal(fixture.first("SELECT state FROM plaid_sync_windows WHERE item_ref='item-sandbox-1'").state, "ready");
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM plaid_sync_stage_transactions").n, 3);
    fixture.control.failOn = null;
    const synced = await syncPlaidItem(fixture.env, "item-sandbox-1", { fetchImpl, now: stamp });
    assertReadyPromotion(synced);
    assert.equal(synced.mutationRestarts, 1);
    assert.equal(synced.resumed_promotion, true);
    assert.equal(fixture.first("SELECT cursor FROM bank_feed_items WHERE item_ref='item-sandbox-1'").cursor, "complete-1");
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM plaid_sync_windows").n, 0);
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM plaid_sync_stage_transactions").n, 0);
    const pending = fixture.first("SELECT pending,removed_at FROM fin_transactions WHERE external_id='pending-1'");
    const posted = fixture.first(
      `SELECT pending_transaction_id,source_iso_currency_code,source_unofficial_currency_code,
              source_provider,source_window_ref,source_page_index
         FROM fin_transactions WHERE external_id='posted-1'`,
    );
    assert.equal(pending.pending, 1);
    assert.ok(pending.removed_at);
    assert.equal(posted.pending_transaction_id, "pending-1");
    assert.equal(posted.source_unofficial_currency_code, null);
    assert.equal(posted.source_iso_currency_code, "USD");
    assert.equal(posted.source_provider, "plaid");
    assert.ok(posted.source_window_ref);
    assert.equal(posted.source_page_index, 1);
    assert.equal(fixture.first(
      "SELECT entity_slug FROM fin_accounts WHERE external_ref='account-1'",
    ).entity_slug, "fixture-company");

    const rawBody = JSON.stringify({
      webhook_type: "TRANSACTIONS",
      webhook_code: "SYNC_UPDATES_AVAILABLE",
      item_id: "item-sandbox-1",
    });
    const issuedAt = Math.floor(Date.parse(stamp) / 1000);
    const publicRouteRefusal = await fixture.worker.fetch(new Request(
      "https://brain.invalid/api/webhooks/plaid",
      { method: "POST", body: rawBody },
    ), fixture.env, { waitUntil() {} });
    assert.equal(publicRouteRefusal.status, 401);
    const signed = await signedWebhook(rawBody, issuedAt);
    signed.publicJwk.expired_at = issuedAt + 60;
    provider.publicJwk = signed.publicJwk;
    const request = () => new Request("https://brain.invalid/api/webhooks/plaid", {
      method: "POST",
      headers: { "Plaid-Verification": signed.jwt, "Content-Type": "application/json" },
      body: rawBody,
    });
    fixture.raw("DELETE FROM plaid_reconciliation WHERE item_ref='item-sandbox-1'");
    fixture.control.failNextBatch = true;
    await assert.rejects(handlePlaidWebhook(fixture.env, request(), { fetchImpl, now: stamp }));
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM plaid_webhook_events").n, 0);
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM plaid_reconciliation").n, 0);

    assert.equal((await handlePlaidWebhook(fixture.env, request(), { fetchImpl, now: stamp })).status, 200);
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM plaid_webhook_events").n, 1);
    assert.equal(fixture.first("SELECT state FROM plaid_reconciliation WHERE item_ref='item-sandbox-1'").state, "pending");
    assert.equal(fixture.first(
      "SELECT expires_at FROM plaid_webhook_keys WHERE key_id='fixture-plaid-key'",
    ).expires_at, new Date((issuedAt + 60) * 1000).toISOString());
    assert.equal(provider.count("/webhook_verification_key/get"), 1);

    fixture.raw("DELETE FROM plaid_reconciliation WHERE item_ref='item-sandbox-1'");
    assert.equal((await handlePlaidWebhook(fixture.env, request(), { fetchImpl, now: stamp })).status, 200);
    assert.equal(fixture.first(
      "SELECT reason FROM plaid_reconciliation WHERE item_ref='item-sandbox-1'",
    ).reason, "webhook_replay_repair");
    assert.equal(provider.count("/webhook_verification_key/get"), 1);

    fixture.raw(
      "UPDATE plaid_webhook_keys SET expires_at='2026-08-30T12:59:59.000Z' WHERE key_id='fixture-plaid-key'",
    );
    assert.equal((await handlePlaidWebhook(fixture.env, request(), { fetchImpl, now: stamp })).status, 200);
    assert.equal(provider.count("/webhook_verification_key/get"), 2);

    fixture.raw("DELETE FROM plaid_webhook_keys WHERE key_id='fixture-plaid-key'");
    provider.publicJwk.expired_at = issuedAt - 1;
    assert.equal((await handlePlaidWebhook(fixture.env, request(), { fetchImpl, now: stamp })).status, 401);
    assert.equal(provider.count("/webhook_verification_key/get"), 3);
    provider.publicJwk.expired_at = issuedAt + 60;

    const scheduled = await runPlaidFeedSlice(fixture.env, { maxItems: 1, fetchImpl, now: stamp });
    assert.equal(scheduled.ran, 1);
    assert.equal(fixture.first("SELECT cursor FROM bank_feed_items WHERE item_ref='item-sandbox-1'").cursor, "complete-2");

    const firstDisconnect = await disconnectPlaidItem(fixture.env, "item-sandbox-1", { fetchImpl, now: stamp });
    assert.equal(firstDisconnect.revocation_state, "unknown");
    assert.equal(firstDisconnect.outcome_unknown, true);
    assert.equal(firstDisconnect.retry_safe, false);
    assert.equal(provider.count("/item/remove"), 1);
    assert.equal(fixture.first(
      "SELECT outcome_state FROM plaid_revocation_outbox WHERE item_ref='item-sandbox-1'",
    ).outcome_state, "unknown");
    assert.notEqual(fixture.first("SELECT access_ciphertext FROM bank_feed_items WHERE item_ref='item-sandbox-1'").access_ciphertext,
      "REMOVED0000000000000000");
    provider.healthAvailable = false;
    fixture.raw("UPDATE plaid_revocation_outbox SET next_attempt_at=? WHERE item_ref='item-sandbox-1'", stamp);
    const unresolved = await drainPlaidRevocations(fixture.env, { maxItems: 1, fetchImpl, now: stamp });
    assert.equal(unresolved.items[0].outcome_unknown, true);
    assert.equal(provider.count("/item/remove"), 1);
    provider.healthAvailable = true;
    provider.removeAvailable = true;
    fixture.raw("UPDATE plaid_revocation_outbox SET next_attempt_at=? WHERE item_ref='item-sandbox-1'", stamp);
    const drained = await drainPlaidRevocations(fixture.env, { maxItems: 1, fetchImpl, now: stamp });
    assert.equal(drained.items[0].confirmed, true);
    assert.equal(drained.items[0].outcome_state, "confirmed");
    assert.equal(provider.count("/item/remove"), 2);
    assert.equal(provider.count("/item/get"), 4);
    assert.equal(fixture.first("SELECT access_ciphertext FROM bank_feed_items WHERE item_ref='item-sandbox-1'").access_ciphertext,
      "REMOVED0000000000000000");
    const status = await plaidFeedStatus(fixture.env);
    assert.equal(status.provider, "plaid");
    assert.equal(status.environment, "sandbox");
  } finally {
    fixture.close();
  }
});

test("a lost public-token exchange response is single-shot and explicitly recoverable", async () => {
  const fixture = await createProductFixture({
    env: {
      BANK_FEED_PROVIDER: "plaid",
      BANK_FEED_ENV: "sandbox",
      BANK_FEED_CLIENT_ID: "fixture-client-id",
      BANK_FEED_SECRET: "fixture-secret",
      BANK_FEED_WRAPPING_KEY_V2: `v2.${"A".repeat(43)}`,
      BRAIN_NAME: "Sandbox Brain",
    },
  });
  const provider = new PlaidSandboxFake();
  provider.exchangeAvailable = false;
  const fetchImpl = provider.fetch.bind(provider);
  const ownerHeaders = await fixture.ownerHeaders();
  const route = async (path, body) => {
    const url = new URL(`https://brain.invalid${path}`);
    return handleBankFeed(fixture.env, new Request(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...ownerHeaders },
      body: JSON.stringify(body),
    }), url, path, { bankFeedFetchImpl: fetchImpl });
  };
  try {
    const link = await (await route("/api/bank-feed/link-token", {
      request_id: "lost-exchange-route-0001",
      mode: "connect",
    })).json();
    const exchangeBody = {
      session_ref: link.session_ref,
      public_token: "public-sandbox-once",
    };
    const first = await route("/api/bank-feed/exchange", exchangeBody);
    assert.equal(first.status, 503);
    const firstBody = await first.json();
    assert.equal(firstBody.code, "PLAID_EXCHANGE_OUTCOME_UNKNOWN");
    assert.equal(firstBody.outcome_unknown, true);
    assert.equal(firstBody.retry_safe, false);
    assert.match(firstBody.recovery, /review this connection/);
    assert.equal(provider.count("/item/public_token/exchange"), 1);

    const replay = await route("/api/bank-feed/exchange", exchangeBody);
    assert.equal(replay.status, 503);
    assert.equal((await replay.json()).outcome_unknown, true);
    assert.equal(provider.count("/item/public_token/exchange"), 1);
    assert.equal(fixture.first(
      "SELECT state FROM plaid_link_operations WHERE session_ref='lost-exchange-route-0001'",
    ).state, "exchange_started");
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM bank_feed_items").n, 0);
  } finally {
    fixture.close();
  }
});

test("concurrent exchange retries atomically claim one single-use public token", async () => {
  const fixture = await createProductFixture({
    env: {
      BANK_FEED_PROVIDER: "plaid",
      BANK_FEED_ENV: "sandbox",
      BANK_FEED_CLIENT_ID: "fixture-client-id",
      BANK_FEED_SECRET: "fixture-secret",
      BANK_FEED_WRAPPING_KEY_V2: `v2.${"A".repeat(43)}`,
      BRAIN_NAME: "Sandbox Brain",
    },
  });
  const provider = new PlaidSandboxFake();
  provider.exchangeDelayMs = 25;
  const fetchImpl = provider.fetch.bind(provider);
  const ownerHeaders = await fixture.ownerHeaders();
  const route = (path, body) => {
    const url = new URL(`https://brain.invalid${path}`);
    return handleBankFeed(fixture.env, new Request(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...ownerHeaders },
      body: JSON.stringify(body),
    }), url, path, { bankFeedFetchImpl: fetchImpl });
  };
  try {
    const link = await (await route("/api/bank-feed/link-token", {
      request_id: "concurrent-exchange-0001",
      mode: "connect",
    })).json();
    const exchangeBody = {
      session_ref: link.session_ref,
      public_token: "public-sandbox-once",
    };
    const responses = await Promise.all([
      route("/api/bank-feed/exchange", exchangeBody),
      route("/api/bank-feed/exchange", exchangeBody),
    ]);
    assert.deepEqual(responses.map((response) => response.status).sort(), [200, 503]);
    const bodies = await Promise.all(responses.map((response) => response.json()));
    const unknown = bodies.find((body) => body.outcome_unknown === true);
    assert.equal(unknown.code, "PLAID_EXCHANGE_OUTCOME_UNKNOWN");
    assert.equal(unknown.retry_safe, false);
    assert.equal(provider.count("/item/public_token/exchange"), 1);
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM bank_feed_items").n, 1);

    const durableReplay = await route("/api/bank-feed/exchange", exchangeBody);
    assert.equal(durableReplay.status, 200);
    assert.equal((await durableReplay.json()).item_ref, "item-sandbox-1");
    assert.equal(provider.count("/item/public_token/exchange"), 1);
  } finally {
    fixture.close();
  }
});

test("empty Transactions Sync stays partial through NOT_READY and INITIAL provider states", async () => {
  const fixture = await createProductFixture({
    env: {
      BANK_FEED_PROVIDER: "plaid",
      BANK_FEED_ENV: "sandbox",
      BANK_FEED_CLIENT_ID: "fixture-client-id",
      BANK_FEED_SECRET: "fixture-secret",
      BANK_FEED_WRAPPING_KEY_V2: `v2.${"A".repeat(43)}`,
      BRAIN_NAME: "Sandbox Brain",
    },
  });
  const provider = new PlaidSandboxFake();
  provider.historySequence = [
    "NOT_READY",
    "INITIAL_UPDATE_COMPLETE",
    "HISTORICAL_UPDATE_COMPLETE",
  ];
  const fetchImpl = provider.fetch.bind(provider);
  const stamp = "2026-08-30T13:00:00.000Z";
  try {
    seedOwnedEntity(fixture, "fixture-company", "Fixture Company");
    const link = await createPlaidLinkToken(fixture.env, {
      url: "https://brain.invalid/app/connect/bank",
      sessionRef: "empty-history-link-0001",
      fetchImpl,
      now: stamp,
    });
    await completePlaidLink(fixture.env, {
      sessionRef: link.session_ref,
      publicToken: "public-sandbox-once",
      fetchImpl,
      now: stamp,
    });
    fixture.raw(
      `INSERT INTO bank_feed_backfill
         (tenant_id,item_ref,requested_days,state,queued_at,started_at,provider_history_state)
       VALUES ('primary','item-sandbox-2',730,'running',?,?,?)`,
      stamp, stamp, "NOT_READY",
    );

    const firstSlice = await runPlaidFeedSlice(fixture.env, { maxItems: 1, fetchImpl, now: stamp });
    assert.equal(firstSlice.ran, 1);
    assert.equal(firstSlice.items[0].status, "assignment_required");
    assert.equal(firstSlice.items[0].cursor_advanced, false);
    const accountRef = fixture.first(
      "SELECT account_ref FROM plaid_account_entity_assignments WHERE item_ref='item-sandbox-1'",
    ).account_ref;
    const ownerHeaders = await fixture.ownerHeaders();
    const assignUrl = new URL("https://brain.invalid/api/bank-feed/accounts/assign");
    const assigned = await handleBankFeed(fixture.env, new Request(assignUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...ownerHeaders },
      body: JSON.stringify({
        request_id: "empty-history-assignment-0001",
        account_ref: accountRef,
        entity_slug: "fixture-company",
      }),
    }), assignUrl, assignUrl.pathname, {});
    assert.equal(assigned.status, 201);

    const notReady = await syncPlaidItem(fixture.env, "item-sandbox-1", { fetchImpl, now: stamp });
    assert.equal(notReady.ok, false);
    assert.equal(notReady.partial, true);
    assertReadyPromotion(notReady);
    assert.equal(notReady.history_state, "running");
    assert.equal(notReady.provider_history_state, "NOT_READY");
    const notReadyBackfill = fixture.first(
      "SELECT state,provider_history_state,finished_at FROM bank_feed_backfill WHERE item_ref='item-sandbox-1'",
    );
    assert.equal(notReadyBackfill.state, "running");
    assert.equal(notReadyBackfill.provider_history_state, "NOT_READY");
    assert.equal(notReadyBackfill.finished_at, null);
    assert.equal(fixture.first(
      "SELECT reason FROM plaid_reconciliation WHERE item_ref='item-sandbox-1'",
    ).reason, "refresh_pending");
    const partialStatus = await plaidFeedStatus(fixture.env);
    assert.equal(partialStatus.connections[0].history.state, "running");
    assert.equal(partialStatus.connections[0].history.provider_history_state, "NOT_READY");
    assert.equal(partialStatus.connections[0].history.partial, true);

    const initial = await syncPlaidItem(fixture.env, "item-sandbox-1", { fetchImpl, now: stamp });
    assert.equal(initial.ok, false);
    assert.equal(initial.partial, true);
    assert.equal(initial.history_state, "running");
    assert.equal(initial.provider_history_state, "INITIAL_UPDATE_COMPLETE");
    assert.equal(fixture.first(
      "SELECT provider_history_state FROM bank_feed_backfill WHERE item_ref='item-sandbox-1'",
    ).provider_history_state, "INITIAL_UPDATE_COMPLETE");

    const historical = await syncPlaidItem(fixture.env, "item-sandbox-1", { fetchImpl, now: stamp });
    assert.equal(historical.ok, true);
    assert.equal(historical.partial, false);
    assert.equal(historical.history_state, "complete");
    assert.equal(historical.provider_history_state, "HISTORICAL_UPDATE_COMPLETE");
    const completeBackfill = fixture.first(
      "SELECT state,provider_history_state,finished_at FROM bank_feed_backfill WHERE item_ref='item-sandbox-1'",
    );
    assert.equal(completeBackfill.state, "complete");
    assert.equal(completeBackfill.provider_history_state, "HISTORICAL_UPDATE_COMPLETE");
    assert.equal(completeBackfill.finished_at, stamp);
    const untouchedItem = fixture.first(
      "SELECT state,provider_history_state,finished_at FROM bank_feed_backfill WHERE item_ref='item-sandbox-2'",
    );
    assert.equal(untouchedItem.state, "running");
    assert.equal(untouchedItem.provider_history_state, "NOT_READY");
    assert.equal(untouchedItem.finished_at, null);
  } finally {
    fixture.close();
  }
});

test("scheduled promotion keeps two Plaid accounts in their exact owner-confirmed entities", async () => {
  const fixture = await createProductFixture({
    env: {
      BANK_FEED_PROVIDER: "plaid",
      BANK_FEED_ENV: "sandbox",
      BANK_FEED_CLIENT_ID: "fixture-client-id",
      BANK_FEED_SECRET: "fixture-secret",
      BANK_FEED_WRAPPING_KEY_V2: `v2.${"A".repeat(43)}`,
      // This legacy Item-level value is intentionally wrong. Promotion must
      // never consult it or fall back to primary.
      BANK_FEED_ENTITY: "wrong-default",
      BRAIN_NAME: "Sandbox Brain",
    },
  });
  const provider = new MultiEntityPlaidFake();
  const fetchImpl = provider.fetch.bind(provider);
  const stamp = new Date().toISOString();
  const later = minutes => new Date(Date.parse(stamp) + minutes * 60_000).toISOString();
  try {
    seedOwnedEntity(fixture, "household", "Household");
    seedOwnedEntity(fixture, "operating-company", "Operating Company");
    seedOwnedEntity(fixture, "closed-company", "Closed Company");
    seedCounterparty(fixture, "outside-buyer");
    fixture.raw("UPDATE fin_entities SET status='closed' WHERE entity_slug='closed-company'");
    const link = await createPlaidLinkToken(fixture.env, {
      url: "https://brain.invalid/app/connect/bank",
      sessionRef: "multi-entity-link-0001",
      fetchImpl,
      now: stamp,
    });
    await completePlaidLink(fixture.env, {
      sessionRef: link.session_ref,
      publicToken: "public-sandbox-once",
      institutionLabel: "Two-Scope Bank",
      fetchImpl,
      now: stamp,
    });

    const staged = await runPlaidFeedSlice(fixture.env, { maxItems: 1, fetchImpl, now: stamp });
    assert.equal(staged.items[0].status, "assignment_required");
    assert.equal(staged.items[0].assignments_remaining, 2);
    assert.equal(fixture.first("SELECT cursor FROM bank_feed_items").cursor, null);
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM fin_accounts").n, 0);
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM fin_transactions").n, 0);

    // Schema 30 can arrive after an older Worker has staged a ready window.
    // Rebuild only the opaque owner refs from D1, without another provider read,
    // and keep the cursor blocked for assignment.
    const accountReadsBeforeResume = provider.count("/accounts/get");
    fixture.raw("DELETE FROM plaid_account_entity_assignments");
    const resumedInventory = await runPlaidFeedSlice(fixture.env, { maxItems: 1, fetchImpl, now: later(6) });
    assert.equal(resumedInventory.items[0].status, "assignment_required");
    assert.equal(resumedInventory.items[0].assignments_remaining, 2);
    assert.equal(provider.count("/accounts/get"), accountReadsBeforeResume);
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM plaid_account_entity_assignments").n, 2);
    assert.equal(fixture.first("SELECT cursor FROM bank_feed_items").cursor, null);

    const refs = fixture.rows(
      "SELECT provider_account_id,account_ref FROM plaid_account_entity_assignments ORDER BY provider_account_id",
    );
    const byProvider = Object.fromEntries(refs.map((row) => [row.provider_account_id, row.account_ref]));
    const ownerHeaders = await fixture.ownerHeaders();
    const assignUrl = new URL("https://brain.invalid/api/bank-feed/accounts/assign");
    const assign = (requestId, accountRef, entitySlug) => handleBankFeed(
      fixture.env,
      new Request(assignUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...ownerHeaders },
        body: JSON.stringify({ request_id: requestId, account_ref: accountRef, entity_slug: entitySlug }),
      }),
      assignUrl,
      assignUrl.pathname,
      {},
    );

    const closed = await assign(
      "multi-entity-closed-0001",
      byProvider["business-account-internal"],
      "closed-company",
    );
    assert.equal(closed.status, 404);
    const counterparty = await assign(
      "multi-entity-counterparty-0001",
      byProvider["business-account-internal"],
      "outside-buyer",
    );
    assert.equal(counterparty.status, 403);
    assert.equal((await counterparty.json()).code, "entity_not_owned");

    const household = await assign(
      "multi-entity-household-0001",
      byProvider["household-account-internal"],
      "household",
    );
    assert.equal(household.status, 201);
    const requestConflict = await assign(
      "multi-entity-household-0001",
      byProvider["household-account-internal"],
      "operating-company",
    );
    assert.equal(requestConflict.status, 409);
    assert.equal((await requestConflict.json()).code, "request_id_conflict");
    const unchanged = await assign(
      "multi-entity-household-unchanged-0001",
      byProvider["household-account-internal"],
      "household",
    );
    assert.equal(unchanged.status, 200);
    assert.deepEqual(await unchanged.json(), {
      assigned: true,
      request_id: "multi-entity-household-unchanged-0001",
      account_ref: byProvider["household-account-internal"],
      masked_identifier: "Household checking ending 1111",
      entity_scope: { entity_slug: "household" },
      entity_label: "Household",
      changed: false,
      activity_event_id: null,
      replayed: false,
    });

    // Model a commit failure before any assignment/event/receipt can land,
    // followed by an unchanged retry carrying the same identity.
    fixture.control.failNextBatch = true;
    const lost = await assign(
      "multi-entity-business-0001",
      byProvider["business-account-internal"],
      "operating-company",
    );
    assert.equal(lost.status, 503);
    assert.equal(fixture.first(
      "SELECT entity_slug FROM plaid_account_entity_assignments WHERE provider_account_id='business-account-internal'",
    ).entity_slug, null);
    const business = await assign(
      "multi-entity-business-0001",
      byProvider["business-account-internal"],
      "operating-company",
    );
    assert.equal(business.status, 201);
    const businessBody = await business.json();
    assert.equal(businessBody.account_ref, byProvider["business-account-internal"]);
    assert.equal(JSON.stringify(businessBody).includes("business-account-internal"), false);

    // A scope that becomes non-live after assignment blocks the already-ready
    // window. Restoring that reviewed entity lets the same scheduled debt
    // promote without asking Plaid for another page.
    fixture.raw("UPDATE fin_entities SET status='closed' WHERE entity_slug='operating-company'");
    const invalidScope = await runPlaidFeedSlice(fixture.env, { maxItems: 1, fetchImpl, now: later(12) });
    assert.equal(invalidScope.items[0].status, "assignment_required");
    assert.equal(invalidScope.items[0].invalid_assignments, 1);
    assert.equal(fixture.first("SELECT cursor FROM bank_feed_items").cursor, null);
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM fin_transactions").n, 0);
    fixture.raw("UPDATE fin_entities SET status='active' WHERE entity_slug='operating-company'");

    const promoted = await runPlaidFeedSlice(fixture.env, { maxItems: 1, fetchImpl, now: later(18) });
    assertReadyPromotion(promoted.items[0]);
    assert.equal(fixture.first("SELECT cursor FROM bank_feed_items").cursor, "multi-entity-complete");
    const assignments = fixture.rows(
      `SELECT f.external_ref,f.entity_slug,t.external_id
         FROM fin_accounts f JOIN fin_transactions t
           ON t.tenant_id=f.tenant_id AND t.account_slug=f.account_slug
        ORDER BY f.external_ref`,
    ).map((row) => ({ ...row }));
    assert.deepEqual(assignments, [
      {
        external_ref: "business-account-internal",
        entity_slug: "operating-company",
        external_id: "business-transaction-internal",
      },
      {
        external_ref: "household-account-internal",
        entity_slug: "household",
        external_id: "household-transaction-internal",
      },
    ]);
    assert.equal(assignments.some((row) => row.entity_slug === "wrong-default" || row.entity_slug === "primary"), false);
    assert.equal(fixture.first(
      "SELECT COUNT(*) AS n FROM owner_activity_events WHERE event_type='bank_account_entity_assigned'",
    ).n, 2);

    // A ledger row lands after preflight but before the assignment batch. The
    // in-batch guard refuses historical reclassification. A retry gives the
    // same stable code and neither attempt creates a receipt or human event.
    fixture.raw("DELETE FROM fin_transactions WHERE external_id='business-transaction-internal'");
    fixture.raw("DELETE FROM fin_balance_snapshots WHERE account_slug IN (SELECT account_slug FROM fin_accounts WHERE external_ref='business-account-internal')");
    const originalDb = fixture.env.DB;
    let injectedHistory = false;
    fixture.env.DB = {
      ...originalDb,
      async batch(statements) {
        if (!injectedHistory) {
          injectedHistory = true;
          const businessAccountSlug = fixture.first(
            "SELECT account_slug FROM fin_accounts WHERE external_ref='business-account-internal'",
          ).account_slug;
          fixture.raw(
            `INSERT INTO fin_transactions
               (tenant_id,txn_uid,account_slug,posted_on,amount_minor,direction,currency,
                description,provenance,source_feed,basis_state,recorded_at)
             VALUES ('primary','plaid:assignment-race',?,'2026-08-30',100,'outflow','USD',
                     'Synthetic assignment race','feed','bank-feed:item-sandbox-1','confirmed',?)`,
            businessAccountSlug,
            stamp,
          );
        }
        return originalDb.batch(statements);
      },
    };
    let raced;
    try {
      raced = await assign(
        "multi-entity-race-0001",
        byProvider["business-account-internal"],
        "household",
      );
    } finally {
      fixture.env.DB = originalDb;
    }
    assert.equal(injectedHistory, true);
    assert.equal(raced.status, 409);
    assert.equal((await raced.json()).code, "bank_account_reassignment_requires_review");
    const racedRetry = await assign(
      "multi-entity-race-0001",
      byProvider["business-account-internal"],
      "household",
    );
    assert.equal(racedRetry.status, 409);
    assert.equal((await racedRetry.json()).code, "bank_account_reassignment_requires_review");
    assert.equal(fixture.first(
      "SELECT entity_slug FROM plaid_account_entity_assignments WHERE provider_account_id='business-account-internal'",
    ).entity_slug, "operating-company");
    assert.equal(fixture.first(
      "SELECT COUNT(*) AS n FROM owner_action_requests WHERE request_id='multi-entity-race-0001'",
    ).n, 0);
    assert.equal(fixture.first(
      "SELECT COUNT(*) AS n FROM owner_activity_events WHERE request_id='multi-entity-race-0001'",
    ).n, 0);
  } finally {
    fixture.close();
  }
});

test("owner account status reports D1 failure as unavailable instead of empty", async () => {
  const fixture = await createProductFixture({
    env: {
      BANK_FEED_PROVIDER: "plaid",
      BANK_FEED_ENV: "sandbox",
      BANK_FEED_CLIENT_ID: "fixture-client-id",
      BANK_FEED_SECRET: "fixture-secret",
      BANK_FEED_WRAPPING_KEY_V2: `v2.${"A".repeat(43)}`,
    },
  });
  try {
    const ownerHeaders = await fixture.ownerHeaders();
    fixture.control.failOn = /FROM bank_feed_items i\s+WHERE i\.tenant_id=\?/;
    const response = await fixture.worker.fetch(new Request(
      "https://brain.invalid/api/bank-feed/accounts",
      { headers: ownerHeaders },
    ), fixture.env, { waitUntil() {} });
    assert.equal(response.status, 503);
    const body = await response.json();
    assert.equal(body.error, "unavailable");
    assert.equal(body.code, "bank_account_status_unavailable");
    assert.equal(body.unavailable, true);
    assert.equal(Object.hasOwn(body, "accounts"), false);
  } finally {
    fixture.close();
  }
});

test("owner account status refuses a partial inventory that could hide another Item", async () => {
  const fixture = await createProductFixture({
    env: {
      BANK_FEED_PROVIDER: "plaid",
      BANK_FEED_ENV: "sandbox",
      BANK_FEED_CLIENT_ID: "fixture-client-id",
      BANK_FEED_SECRET: "fixture-secret",
      BANK_FEED_WRAPPING_KEY_V2: `v2.${"A".repeat(43)}`,
    },
  });
  try {
    for (const [itemRef, label] of [
      ["item-with-inventory", "Visible fixture bank"],
      ["item-without-inventory", "Missing fixture bank"],
    ]) {
      fixture.raw(
        `INSERT INTO bank_feed_items
           (tenant_id,item_ref,institution_label,access_ciphertext,access_iv,key_version,
            environment,status,connected_at)
         VALUES ('primary',?,?,'AAAAAAAAAAAAAAAA','BBBBBBBB',2,
                 'sandbox','connected','2026-08-30T00:00:00Z')`,
        itemRef,
        label,
      );
    }
    fixture.raw(
      `INSERT INTO plaid_account_entity_assignments
         (tenant_id,item_ref,provider_account_id,account_ref,entity_slug,
          discovered_at,last_seen_at,assigned_at,updated_at)
       VALUES ('primary','item-with-inventory','provider-account-private',
               'acct_0123456789abcdef0123456789abcdef',NULL,
               '2026-08-30T00:00:00Z','2026-08-30T00:00:00Z',NULL,
               '2026-08-30T00:00:00Z')`,
    );
    const ownerHeaders = await fixture.ownerHeaders();
    const response = await fixture.worker.fetch(new Request(
      "https://brain.invalid/api/bank-feed/accounts",
      { headers: ownerHeaders },
    ), fixture.env, { waitUntil() {} });
    assert.equal(response.status, 503);
    const body = await response.json();
    assert.equal(body.error, "unavailable");
    assert.equal(body.code, "plaid_account_inventory_unavailable");
    assert.equal(body.unavailable, true);
    assert.equal(Object.hasOwn(body, "accounts"), false);
    assert.equal(JSON.stringify(body).includes("item-without-inventory"), false);
  } finally {
    fixture.close();
  }
});

// Adversarial provider identities and staged-window containment use the actual
// runtime and SQLite. Every identifier and financial row here is synthetic.
async function containmentFixture(accountIds, page = {}) {
  const fixture = await createProductFixture({ env: {
    BANK_FEED_PROVIDER: "plaid", BANK_FEED_ENV: "sandbox",
    BANK_FEED_CLIENT_ID: "fixture-client-id", BANK_FEED_SECRET: "fixture-secret",
    BANK_FEED_WRAPPING_KEY_V2: `v2.${"A".repeat(43)}`, BRAIN_NAME: "Sandbox Brain",
  } });
  seedOwnedEntity(fixture, "household", "Household");
  seedOwnedEntity(fixture, "business", "Business");
  const provider = new PlaidSandboxFake();
  const state = { fetchPaths: [], page: {
    added: accountIds.map((account_id, index) => ({
      transaction_id: `identity-transaction-${index}`, account_id, amount: "12.00",
      iso_currency_code: "USD", date: "2026-08-30", pending: false, name: "Synthetic identity fixture",
    })), modified: [], removed: [], next_cursor: "identity-complete", has_more: false,
    transactions_update_status: "HISTORICAL_UPDATE_COMPLETE", ...page,
  }, now: "2026-08-30T13:00:00.000Z", accounts: accountIds.map((account_id, index) => ({
    account_id, name: `Synthetic account ${index}`, mask: String(1000 + index),
    type: "depository", subtype: "checking", balances: { current: "100.00", iso_currency_code: "USD" },
  })) };
  const fetchImpl = async (url, init) => {
    const path = new URL(url).pathname;
    state.fetchPaths.push(path);
    if (path === "/accounts/get") return jsonResponse({ accounts: state.accounts });
    if (path === "/transactions/sync") {
      state.syncOptions = JSON.parse(init.body).options;
      return jsonResponse(state.page);
    }
    return provider.fetch(url, init);
  };
  const now = "2026-08-30T13:00:00.000Z";
  const link = await createPlaidLinkToken(fixture.env, {
    url: "https://brain.invalid/app/connect/bank", sessionRef: "identity-contained-link-0001", fetchImpl, now,
  });
  await completePlaidLink(fixture.env, {
    sessionRef: link.session_ref, publicToken: "public-sandbox-once", fetchImpl, now,
  });
  const run = () => syncPlaidItem(fixture.env, "item-sandbox-1", { fetchImpl, now: state.now });
  const assignAll = async () => {
    const { assignPlaidAccountEntity } = await import("../src/lib/plaid-account-entities.js");
    for (const [index, account] of fixture.rows(
      "SELECT account_ref FROM plaid_account_entity_assignments ORDER BY provider_account_id",
    ).entries()) {
      await assignPlaidAccountEntity(fixture.env, {
        request_id: `identity-assignment-${index}`, account_ref: account.account_ref,
        entity_slug: index % 2 ? "business" : "household",
      }, { now });
    }
  };
  return { fixture, state, run, assignAll, fetchImpl };
}

test("Plaid transfer evidence survives promotion and keeps the owner and payer amounts distinct", async t => {
  const posting = (id, account, date, amount, original_description, options = {}) => {
    const primary = options.primary || (amount < 0 ? "TRANSFER_IN" : "TRANSFER_OUT");
    return {
      transaction_id: id, account_id: account, amount, date, authorized_date: date,
      iso_currency_code: "USD", unofficial_currency_code: null, pending: false, pending_transaction_id: null,
      name: options.name || "Online Transfer", merchant_name: null, original_description,
      payment_channel: options.channel || "online", counterparties: options.counterparties || [],
      personal_finance_category: { primary, detailed: options.detailed || primary + "_ACCOUNT_TRANSFER", confidence_level: "HIGH" },
    };
  };
  const move = [
    posting("move-debit", "checking-a", "2026-08-05", 500.11,
      "Online Transfer Ref #Q18G-A to CHK ...1001 08/05"),
    posting("move-credit", "checking-b", "2026-08-07", -500.11, "ACH Credit Trace #J4X9923"),
    posting("generic-debit", "checking-a", "2026-08-12", 200.07, "ACH Debit Trace #U41"),
    posting("generic-credit", "checking-b", "2026-08-13", -200.07, "Funds Transfer Ref. #W8B"),
    posting("wire-unlinked", "checking-b", "2026-08-14", -121.23,
      "Incoming Wire From Northwind Bank Ref #ZX87G 2026-08-14", {
        detailed: "TRANSFER_IN_WIRE", channel: "other",
        counterparties: [{ name: "Northwind Bank", type: "financial_institution", entity_id: "fixture-northwind" }],
      }),
  ];
  const app = { name: "Zelle", type: "payment_app", entity_id: "fixture-zelle" };
  const customers = ["08", "15", "22"].map((day, index) => posting("zelle-" + day, "checking-b", "2026-08-" + day,
    -30.01, "Zelle Payment From Orchard Studio Conf #ZP1" + index + " 08/" + day + "/2026",
    { counterparties: [app], name: "Zelle Transfer" }));
  const controls = [
    posting("other-party", "checking-b", "2026-08-05", -500.11,
      "ACH Credit From Juniper Studio Ref #CA32", {
        counterparties: [{ name: "Juniper Studio", type: "income_source", entity_id: "fixture-juniper" }],
      }),
    posting("cash-deposit", "checking-b", "2026-08-16", -15.12, "Cash Deposit",
      { name: "Cash Deposit", detailed: "TRANSFER_IN_DEPOSIT" }),
    posting("store-credit", "checking-b", "2026-08-17", -11.05, "Funds Transfer",
      { channel: "in store" }),
  ];
  const repeating = ["2026-06", "2026-07", "2026-08"].map((month, index) => posting("repeat-" + index,
    "checking-a", month + "-04", 17.51, "Outgoing Wire To Cedar Studio Ref #WT4" + index + " " + month + "-04",
    { detailed: "TRANSFER_OUT_WIRE" }));
  const { fixture, state, run, assignAll } = await containmentFixture(["checking-a", "checking-b"],
    { added: [...move, ...customers, ...controls, ...repeating] });
  t.after(() => fixture.close());
  fixture.env.BRAIN_TIMEZONE = "UTC";
  // Preserve the staged payload across the owner assignment and promotion.
  assert.equal((await run()).status, "assignment_required");
  assert.deepEqual(state.syncOptions, { include_original_description: true });
  assert.equal(fixture.first("SELECT COUNT(*) AS n FROM fin_transactions").n, 0);
  await assignAll();
  await run();
  state.page = { ...state.page, added: [], next_cursor: "verified-transfer-fixture" };
  assert.equal((await run()).ok, true);
  const stored = fixture.first("SELECT description,plaid_details_json FROM fin_transactions t JOIN fin_plaid_transaction_evidence p ON p.transaction_id=t.id WHERE external_id='wire-unlinked'");
  assert.equal(stored.description, "Online Transfer");
  assert.deepEqual(JSON.parse(stored.plaid_details_json), {
    original_description: move[4].original_description, payment_channel: "other",
    counterparties: [{ name: "Northwind Bank", type: "financial_institution", entity_id: "fixture-northwind" }],
    category_primary: "TRANSFER_IN", category_detailed: "TRANSFER_IN_WIRE",
  });
  let emailFallbacks = 0;
  const ask = async () => (await withLedgerAnswer({ env: fixture.env, question: "Who paid me this month?", now: Date.parse(state.now),
    grantScope: { all: true }, scopePrincipalKind: "owner" }, async gap => {
    emailFallbacks++;
    return Response.json({ gap, results: [{ source: "gmail", title: "August transfer", snippet:
      "We scheduled a transfer for $900 on Friday. That amount may change. The bank statement will show what posted." }] });
  })).json();
  const answer = await ask();
  assert.ok(answer.ledger, JSON.stringify(answer));
  const { ledger } = answer;
  assert.equal(ledger.total_minor, 61631);
  assert.deepEqual(ledger.not_payments.rows.map(row => [row.amount_minor, row.verified]).sort((a, b) => a[0] - b[0]),
    [[12123, false], [20007, false], [50011, false]]);
  assert.deepEqual(ledger.groups.filter(group => /orchard|juniper/.test(group.merchant))
    .map(group => [group.merchant, group.total_minor, group.citations.length]).sort(),
  [["juniper studio", 50011, 1], ["orchard studio", 9003, 3]]);
  const query = () => queryMoney(fixture.env, { sql: "SELECT txn_uid, income_minor, transfer_basis FROM txn WHERE direction='inflow' ORDER BY txn_uid" });
  const { rows } = await query();
  assert.deepEqual(rows.map(row => [row.txn_uid, row.income_minor, row.transfer_basis]), [
    ["plaid:cash-deposit", 1512, null], ["plaid:generic-credit", 0, "plaid_transfer_categories"],
    ["plaid:move-credit", 0, null], ["plaid:other-party", 50011, null], ["plaid:store-credit", 1105, null],
    ["plaid:wire-unlinked", 0, null], ["plaid:zelle-08", 3001, null], ["plaid:zelle-15", 3001, null], ["plaid:zelle-22", 3001, null],
  ]);
  const grouped = await queryMoney(fixture.env, { sql: "SELECT payer_group, COUNT(*) AS n, SUM(income_minor) AS amount FROM txn WHERE txn_uid LIKE 'plaid:zelle-%' GROUP BY payer_group" });
  assert.deepEqual(grouped.rows.map(row => [row.payer_group, row.n, row.amount]), [["zelle payment from orchard studio", 3, 9003]]);
  await assert.rejects(queryMoney(fixture.env, { sql: "SELECT plaid_details_json FROM fin_plaid_transaction_evidence" }));
  // A one-cent correction removes the competing credit. The remaining
  // same-currency, two-day match now has enough evidence to be verified.
  state.now = "2026-08-30T14:00:00.000Z";
  state.page = { ...state.page, modified: [{ ...controls[0], amount: -500.12 }], next_cursor: "corrected-transfer-fixture" };
  assert.equal((await run()).ok, true);
  const corrected = (await ask()).ledger;
  assert.equal(emailFallbacks, 0);
  assert.equal(corrected.total_minor, 61632);
  assert.equal(corrected.not_payments.rows.find(row => row.amount_minor === 50011).verified, true);
  assert.equal((await query()).rows.find(row => row.txn_uid === "plaid:move-credit").transfer_basis, "plaid_transfer_endpoint");
  const savedRepeats = fixture.rows("SELECT t.*,p.plaid_details_json FROM fin_transactions t JOIN fin_plaid_transaction_evidence p ON p.transaction_id=t.id WHERE external_id LIKE 'repeat-%'");
  for (const detectRecurring of [ledgerRecurring, moneyRecurring]) {
    const [group] = detectRecurring(savedRepeats, "2026-08-30");
    assert.deepEqual([group.merchant, group.cadence, group.monthly_minor, group.rows.length],
      ["outgoing wire to cedar studio", "monthly", 1751, 3]);
  }
});

function seedIdentityLedgerAccount(fixture, { slug, external, source = "bank-feed:item-sandbox-1", entity = "household" }) {
  fixture.raw(`INSERT INTO fin_accounts
    (tenant_id,account_slug,entity_slug,label,account_kind,balance_role,external_ref,
     provenance,source_feed,basis_state,recorded_at)
    VALUES ('primary',?,?,'Synthetic existing account','checking','asset',?,'feed',?,'confirmed','2026-08-01')`,
  slug, entity, external, source);
}
function seedIdentityLedgerTransaction(fixture, { uid, external, account, source, pending = 0 }) {
  fixture.raw(`INSERT INTO fin_transactions
    (tenant_id,txn_uid,account_slug,posted_on,amount_minor,direction,currency,description,
     external_id,pending,provenance,source_feed,basis_state,recorded_at)
    VALUES ('primary',?,?,'2026-08-01',100,'outflow','USD','Synthetic existing history',?,?,
            'feed',?,'confirmed','2026-08-01')`, uid, account, external, pending, source);
}
const oldAccountSlug = (accountId) => `plaid-item-sandbox-1-${accountId}`.toLowerCase().replace(/[^a-z0-9_-]/g, "-").slice(0, 64);

test("long and case-sensitive Plaid identities retain four distinct account scopes", async () => {
  const ids = [`${"shared-prefix-".repeat(5)}a`, `${"shared-prefix-".repeat(5)}b`, "CaseSensitive", "casesensitive"];
  const { fixture, run, assignAll } = await containmentFixture(ids);
  try {
    assert.equal((await run()).status, "assignment_required");
    await assignAll();
    assertReadyPromotion(await run());
    const accounts = fixture.rows("SELECT account_slug,external_ref,entity_slug FROM fin_accounts ORDER BY external_ref");
    assert.equal(accounts.length, 4);
    assert.equal(new Set(accounts.map(row => row.account_slug)).size, 4);
    assert.deepEqual(accounts.map(row => row.external_ref).sort(), [...ids].sort());
    assert.equal(fixture.first(`SELECT COUNT(*) AS n FROM fin_transactions t
      JOIN fin_accounts f ON f.tenant_id=t.tenant_id AND f.account_slug=t.account_slug
      JOIN plaid_account_entity_assignments a ON a.tenant_id=f.tenant_id AND a.provider_account_id=f.external_ref
       AND a.item_ref='item-sandbox-1' AND a.entity_slug=f.entity_slug`).n, 4);
  } finally { fixture.close(); }
});

test("legacy ledger mapping survives a stored ready window without moving history", async () => {
  const { fixture, run, assignAll } = await containmentFixture(["legacy-account"]);
  try {
    assert.equal((await run()).status, "assignment_required");
    const legacy = oldAccountSlug("legacy-account");
    seedIdentityLedgerAccount(fixture, { slug: legacy, external: "legacy-account" });
    seedIdentityLedgerTransaction(fixture, { uid: "existing-legacy-history", external: "older", account: legacy, source: "bank-feed:item-sandbox-1" });
    fixture.raw("UPDATE plaid_sync_stage_accounts SET account_slug=?", legacy);
    fixture.raw("UPDATE plaid_sync_stage_transactions SET account_slug=?", legacy);
    await assignAll();
    assertReadyPromotion(await run());
    assert.deepEqual(fixture.rows("SELECT DISTINCT account_slug FROM fin_transactions").map(row => row.account_slug), [legacy]);
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM fin_accounts").n, 1);
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM fin_transactions WHERE txn_uid='existing-legacy-history'").n, 1);
  } finally { fixture.close(); }
});

test("an existing lossy Plaid collision is held without reassigning its ledger", async () => {
  const ids = [`${"shared-prefix-".repeat(5)}a`, `${"shared-prefix-".repeat(5)}b`];
  const { fixture, run } = await containmentFixture(ids);
  try {
    const legacy = oldAccountSlug(ids[0]);
    assert.equal(legacy, oldAccountSlug(ids[1]));
    seedIdentityLedgerAccount(fixture, { slug: legacy, external: ids[0] });
    seedIdentityLedgerTransaction(fixture, { uid: "existing-collision-history", external: "older", account: legacy, source: "bank-feed:item-sandbox-1" });
    const result = await run();
    assert.equal(result.ok, false);
    assert.equal(result.code, "plaid_account_identity_conflict");
    assert.equal(fixture.first("SELECT cursor FROM bank_feed_items").cursor, null);
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM fin_accounts").n, 1);
    assert.equal(fixture.first("SELECT entity_slug FROM fin_accounts").entity_slug, "household");
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM fin_transactions").n, 1);
  } finally { fixture.close(); }
});

test("an unknown transaction account cannot promote a reviewed Plaid window", async () => {
  const { fixture, run, assignAll } = await containmentFixture(["known-account"], { added: [{
    transaction_id: "orphan-transaction", account_id: "absent-account", amount: "12.00",
    iso_currency_code: "USD", date: "2026-08-30", pending: false, name: "Synthetic unknown account",
  }] });
  try {
    await run();
    await assignAll();
    const result = await run();
    assert.equal(result.ok, false);
    assert.equal(result.code, "plaid_transaction_account_unreviewed");
    assert.equal(fixture.first("SELECT cursor FROM bank_feed_items").cursor, null);
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM fin_accounts").n, 0);
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM fin_transactions").n, 0);
  } finally { fixture.close(); }
});

test("Plaid removal and pending replacement never tombstone another feed's external ID", async () => {
  const transaction = (id, pending = false) => ({ transaction_id: id, account_id: "account-contained",
    amount: "12.00", iso_currency_code: "USD", date: "2026-08-30", pending, name: "Synthetic source containment" });
  const { fixture, state, run, assignAll } = await containmentFixture(["account-contained"], {
    added: [transaction("shared-removed"), transaction("shared-pending", true)],
  });
  try {
    await run(); await assignAll(); assertReadyPromotion(await run());
    seedIdentityLedgerAccount(fixture, { slug: "unrelated-account", external: "other-account", source: "other-feed:item-2" });
    for (const [id, pending] of [["shared-removed", 0], ["shared-pending", 1]]) {
      seedIdentityLedgerTransaction(fixture, { uid: `other:${id}`, external: id, account: "unrelated-account", source: "other-feed:item-2", pending });
    }
    state.page = { ...state.page, next_cursor: "contained-after-removal", added: [{ ...transaction("posted-new"), pending_transaction_id: "shared-pending" }], removed: [{ transaction_id: "shared-removed" }] };
    assert.equal((await run()).ok, true);
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM fin_transactions WHERE source_feed='other-feed:item-2' AND removed_at IS NULL").n, 2);
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM fin_transactions WHERE source_feed='bank-feed:item-sandbox-1' AND removed_at IS NOT NULL").n, 2);
    assert.equal(fixture.first("SELECT recorded_at FROM fin_accounts WHERE account_slug='unrelated-account'").recorded_at, "2026-08-01");
  } finally { fixture.close(); }
});

test("Plaid incremental and empty windows preserve the historical coverage start", async () => {
  const { fixture, state, run, assignAll } = await containmentFixture(["coverage-account"]);
  try {
    state.page.added[0].date = "2024-01-02";
    await run(); await assignAll(); assertReadyPromotion(await run());
    state.page = { ...state.page, next_cursor: "later-incremental", added: [{ ...state.page.added[0], transaction_id: "later-transaction", date: "2026-08-29" }] };
    assert.equal((await run()).ok, true);
    assert.equal(fixture.first("SELECT covered_from FROM fin_account_coverage").covered_from, "2024-01-02");
    state.page = { ...state.page, next_cursor: "empty-incremental", added: [] };
    assert.equal((await run()).ok, true);
    assert.equal(fixture.first("SELECT covered_from FROM fin_account_coverage").covered_from, "2024-01-02");
  } finally { fixture.close(); }
});

test("Plaid promotes observed nullable balances with exact currency and liability signs", async () => {
  const { fixture, state, run, assignAll } = await containmentFixture(["usd-liability", "jpy-balance", "bhd-balance"], { added: [] });
  try {
    state.accounts[0] = { ...state.accounts[0], type: "credit", subtype: "credit card", balances: { current: "-12.34", available: null, iso_currency_code: "USD" } };
    state.accounts[1].balances = { current: "125", available: "0", iso_currency_code: "JPY" };
    state.accounts[2].balances = { current: "1.234", available: null, iso_currency_code: "BHD" };
    await run(); await assignAll(); assertReadyPromotion(await run());
    const rows = fixture.rows(`SELECT f.external_ref,f.balance_role,b.current_minor,b.available_minor,b.currency,b.recorded_at
      FROM fin_balance_snapshots b JOIN fin_accounts f ON f.account_slug=b.account_slug AND f.tenant_id=b.tenant_id ORDER BY f.external_ref`).map(row => ({ ...row }));
    assert.deepEqual(rows, [
      { external_ref: "bhd-balance", balance_role: "asset", current_minor: 1234, available_minor: null, currency: "BHD", recorded_at: state.now },
      { external_ref: "jpy-balance", balance_role: "asset", current_minor: 125, available_minor: 0, currency: "JPY", recorded_at: state.now },
      { external_ref: "usd-liability", balance_role: "liability", current_minor: -1234, available_minor: null, currency: "USD", recorded_at: state.now },
    ]);
  } finally { fixture.close(); }
});

test("Plaid missing balances stay null and an older same-day observation cannot overwrite a newer one", async () => {
  const { fixture, state, run, assignAll } = await containmentFixture(["observation-account"], { added: [] });
  try {
    state.accounts[0].balances.available = "90.00";
    await run(); await assignAll(); assertReadyPromotion(await run());
    state.now = "2026-08-30T15:00:00.000Z";
    state.accounts[0].balances = { current: null, available: null, iso_currency_code: "USD" };
    state.page.next_cursor = "newer-empty-balances";
    assert.equal((await run()).ok, true);
    const newer = { ...fixture.first("SELECT current_minor,available_minor,recorded_at FROM fin_balance_snapshots") };
    assert.deepEqual(newer, { current_minor: null, available_minor: null, recorded_at: state.now });
    state.now = "2026-08-30T14:00:00.000Z";
    state.accounts[0].balances = { current: "999.00", available: "999.00", iso_currency_code: "USD" };
    state.page.next_cursor = "older-observation";
    assert.equal((await run()).ok, true);
    assert.deepEqual({ ...fixture.first("SELECT current_minor,available_minor,recorded_at FROM fin_balance_snapshots") }, newer);
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM fin_balance_snapshots").n, 1);
  } finally { fixture.close(); }
});

test("Plaid refuses unsupported currencies and unsafe magnitudes instead of truncating or assuming USD", async () => {
  for (const [currency, value] of [["USD", "90071992547409.92"], ["ZZZ", "10.00"], [null, "10.00"]]) {
    const { fixture, state, run } = await containmentFixture(["invalid-balance"], { added: [] });
    try {
      state.accounts[0].balances = { current: value, iso_currency_code: currency };
      const result = await run();
      assert.equal(result.ok, false);
      assert.match(result.code, /^plaid_(?:currency_unsupported|amount_not_representable)$/);
      assert.equal(fixture.first("SELECT cursor FROM bank_feed_items").cursor, null);
      assert.equal(fixture.first("SELECT COUNT(*) AS n FROM fin_balance_snapshots").n, 0);
    } finally { fixture.close(); }
  }
});

test("Plaid rounds finer-than-minor-unit precision half-even with a flag instead of failing the Item", async () => {
  // These exact values were refused before, which failed every account at the
  // institution. They now promote rounded, flagged, and with the exact decimal.
  const { fixture, state, run, assignAll } = await containmentFixture(["usd-precision", "jpy-precision"]);
  try {
    state.accounts[0].balances = { current: "12.001", iso_currency_code: "USD" };
    state.accounts[1].balances = { current: "1.5", iso_currency_code: "JPY" };
    state.page.added[0].amount = "12.001";
    await run(); await assignAll(); assertReadyPromotion(await run());
    assert.equal(fixture.first("SELECT cursor FROM bank_feed_items").cursor, "identity-complete");
    const balances = fixture.rows(`SELECT f.external_ref,b.current_minor,b.currency,b.source_locator
      FROM fin_balance_snapshots b JOIN fin_accounts f ON f.account_slug=b.account_slug AND f.tenant_id=b.tenant_id
      ORDER BY f.external_ref`).map(row => ({ ...row, rounded: /#minor_rounded=current$/.test(row.source_locator) }));
    assert.deepEqual(balances.map(({ external_ref, current_minor, currency, rounded }) => ({ external_ref, current_minor, currency, rounded })), [
      { external_ref: "jpy-precision", current_minor: 2, currency: "JPY", rounded: true },
      { external_ref: "usd-precision", current_minor: 1200, currency: "USD", rounded: true },
    ]);
    const line = fixture.first("SELECT amount_minor,source_amount_decimal,source_locator FROM fin_transactions WHERE external_id='identity-transaction-0'");
    assert.equal(line.amount_minor, 1200);
    assert.equal(line.source_amount_decimal, "12.001");
    assert.match(line.source_locator, /#minor_rounded$/);
  } finally { fixture.close(); }
});

test("Plaid preserves the largest safe exact minor amount and accepts insignificant trailing zeroes", async () => {
  const { fixture, state, run, assignAll } = await containmentFixture(["exact-limit"]);
  try {
    state.accounts[0].balances = { current: "90071992547409.91", available: "12.3400", iso_currency_code: "USD" };
    state.page.added[0].amount = "-90071992547409.91";
    await run(); await assignAll(); assertReadyPromotion(await run());
    assert.equal(fixture.first("SELECT current_minor FROM fin_balance_snapshots").current_minor, Number.MAX_SAFE_INTEGER);
    assert.equal(fixture.first("SELECT available_minor FROM fin_balance_snapshots").available_minor, 1234);
    assert.deepEqual({ ...fixture.first("SELECT amount_minor,raw_amount_minor,direction FROM fin_transactions") },
      { amount_minor: Number.MAX_SAFE_INTEGER, raw_amount_minor: -Number.MAX_SAFE_INTEGER, direction: "inflow" });
    state.page = { ...state.page, next_cursor: "same-observation-retry", added: [] };
    assert.equal((await run()).ok, true);
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM fin_balance_snapshots").n, 1);
  } finally { fixture.close(); }
});

test("Plaid refuses old ready-window truncated amounts before any ledger or cursor promotion", async () => {
  for (const table of ["plaid_sync_stage_accounts", "plaid_sync_stage_transactions"]) {
    const { fixture, run, assignAll } = await containmentFixture(["stored-exactness"]);
    try {
      assert.equal((await run()).status, "assignment_required");
      if (table === "plaid_sync_stage_accounts") fixture.raw("UPDATE plaid_sync_stage_accounts SET current_balance_decimal='12.001',current_balance_minor=1200");
      else fixture.raw("UPDATE plaid_sync_stage_transactions SET amount_decimal='12.001',amount_minor=1200");
      await assignAll();
      const result = await run();
      assert.equal(result.ok, false);
      assert.equal(result.code, "plaid_amount_not_representable");
      assert.equal(fixture.first("SELECT cursor FROM bank_feed_items").cursor, null);
      assert.equal(fixture.first("SELECT COUNT(*) AS n FROM fin_accounts").n, 0);
      assert.equal(fixture.first("SELECT COUNT(*) AS n FROM fin_transactions").n, 0);
      assert.equal(fixture.first("SELECT COUNT(*) AS n FROM fin_balance_snapshots").n, 0);
    } finally { fixture.close(); }
  }
});

test("Plaid ready-window balances keep their observation time and reject future observation claims", async () => {
  for (const future of [false, true]) {
    const { fixture, state, run, assignAll } = await containmentFixture(["staged-observation"], { added: [] });
    try {
      assert.equal((await run()).status, "assignment_required");
      const original = state.now;
      // The prior Worker had no explicit observation field; its window start
      // is conservative evidence and must not become the later promotion time.
      fixture.raw("UPDATE plaid_sync_stage_accounts SET provenance_json=json_remove(provenance_json,'$.observedAt')");
      state.now = "2026-08-31T13:00:00.000Z";
      if (future) fixture.raw("UPDATE plaid_sync_stage_accounts SET provenance_json=json_set(provenance_json,'$.observedAt','2026-09-01T13:00:00.000Z')");
      await assignAll();
      const result = await run();
      if (future) assert.equal(result.ok, false);
      else assertReadyPromotion(result);
      if (future) {
        assert.equal(result.code, "plaid_balance_observation_invalid");
        assert.equal(fixture.first("SELECT cursor FROM bank_feed_items").cursor, null);
        assert.equal(fixture.first("SELECT COUNT(*) AS n FROM fin_balance_snapshots").n, 0);
      } else {
        assert.deepEqual({ ...fixture.first("SELECT as_of_date,recorded_at FROM fin_balance_snapshots") },
          { as_of_date: "2026-08-30", recorded_at: original });
      }
    } finally { fixture.close(); }
  }
});

test("Plaid cannot overwrite another feed's existing transaction identity or balance snapshot", async () => {
  for (const target of ["transaction", "balance"]) {
    const { fixture, state, run, assignAll } = await containmentFixture(["foreign-collision"]);
    try {
      await run(); await assignAll();
      const slug = fixture.first("SELECT account_slug FROM plaid_sync_stage_accounts").account_slug;
      if (target === "transaction") {
        seedIdentityLedgerAccount(fixture, { slug: "other-feed-account", external: "other-account", source: "other-feed:item-2" });
        seedIdentityLedgerTransaction(fixture, { uid: "plaid:identity-transaction-0", external: "identity-transaction-0", account: "other-feed-account", source: "other-feed:item-2" });
      } else {
        fixture.raw(`INSERT INTO fin_balance_snapshots
          (tenant_id,account_slug,as_of_date,current_minor,currency,provenance,source_feed,basis_state,recorded_at)
          VALUES ('primary',?,'2026-08-30',777,'USD','feed','other-feed:item-2','confirmed',?)`, slug, state.now);
      }
      const result = await run();
      assert.equal(result.ok, false);
      assert.equal(fixture.first("SELECT cursor FROM bank_feed_items").cursor, null);
      assert.equal(fixture.first("SELECT COUNT(*) AS n FROM fin_transactions WHERE source_feed='bank-feed:item-sandbox-1'").n, 0);
      assert.equal(fixture.first("SELECT COUNT(*) AS n FROM fin_accounts WHERE source_feed='bank-feed:item-sandbox-1'").n, 0);
      if (target === "transaction") assert.equal(fixture.first("SELECT source_feed FROM fin_transactions").source_feed, "other-feed:item-2");
      else assert.equal(fixture.first("SELECT current_minor FROM fin_balance_snapshots").current_minor, 777);
    } finally { fixture.close(); }
  }
});

test("Plaid unofficial transaction currency is held without assuming USD", async () => {
  const { fixture, state, run, assignAll } = await containmentFixture(["unofficial-transaction"]);
  try {
    state.page.added[0].iso_currency_code = null;
    state.page.added[0].unofficial_currency_code = "XBT";
    await run(); await assignAll();
    const result = await run();
    assert.equal(result.ok, false);
    assert.equal(result.code, "plaid_currency_unsupported");
    assert.equal(fixture.first("SELECT cursor FROM bank_feed_items").cursor, null);
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM fin_transactions").n, 0);
  } finally { fixture.close(); }
});

test("Plaid account reassignment cannot silently move balance-only history", async () => {
  const { fixture, run, assignAll } = await containmentFixture(["balance-only-history"], { added: [] });
  try {
    await run(); await assignAll(); assertReadyPromotion(await run());
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM fin_transactions").n, 0);
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM fin_balance_snapshots").n, 1);
    const { assignPlaidAccountEntity } = await import("../src/lib/plaid-account-entities.js");
    await assert.rejects(assignPlaidAccountEntity(fixture.env, {
      request_id: "balance-history-reassignment-0001",
      account_ref: fixture.first("SELECT account_ref FROM plaid_account_entity_assignments").account_ref,
      entity_slug: "business",
    }), error => error.code === "bank_account_reassignment_requires_review");
    assert.equal(fixture.first("SELECT entity_slug FROM fin_accounts").entity_slug, "household");
    assert.equal(fixture.first("SELECT entity_slug FROM plaid_account_entity_assignments").entity_slug, "household");
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM owner_action_requests WHERE request_id='balance-history-reassignment-0001'").n, 0);
  } finally { fixture.close(); }
});

test("reviewed Plaid reassignment refreshes the committed move once and permits later promotion", async () => {
  const { fixture, state, run, assignAll, fetchImpl } = await containmentFixture(["reviewed-move-account"]);
  try {
    state.now = "2099-01-15T13:00:00.000Z";
    assert.equal((await run()).status, "assignment_required");
    await assignAll();
    assertReadyPromotion(await run());
    const account = fixture.first(
      `SELECT a.account_ref,f.account_slug
         FROM plaid_account_entity_assignments a
         JOIN fin_accounts f ON f.tenant_id=a.tenant_id
          AND f.external_ref=a.provider_account_id
          AND f.source_feed=('bank-feed:'||a.item_ref)
          AND f.superseded_by_id IS NULL`,
    );

    const ownerHeaders = await fixture.ownerHeaders();
    const routeUrl = new URL("https://brain.invalid/api/bank-feed/accounts/reassign");
    const route = async (body, headers = ownerHeaders, ctx = {}) => {
      const response = await handleBankFeed(fixture.env, new Request(routeUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
      }), routeUrl, routeUrl.pathname, ctx);
      return { status: response.status, body: await response.json() };
    };
    const scopedHeaders = await fixture.ownerHeaders({ grantId: "grant-review-fixture" });
    const scoped = await route({
      mode: "preview",
      account_ref: account.account_ref,
      from_entity_slug: "household",
      to_entity_slug: "business",
    }, scopedHeaders);
    assert.equal(scoped.status, 403);
    assert.equal(scoped.body.code, "owner_required");

    const previewBackground = [];
    const preview = await route({
      mode: "preview",
      account_ref: account.account_ref,
      from_entity_slug: "household",
      to_entity_slug: "business",
    }, ownerHeaders, {
      bankFeedFetchImpl: fetchImpl,
      waitUntil(promise) { previewBackground.push(Promise.resolve(promise)); },
    });
    assert.equal(preview.status, 200);
    assert.deepEqual(preview.body.from_owner, { entity_slug: "household", label: "Household" });
    assert.deepEqual(preview.body.to_owner, { entity_slug: "business", label: "Business" });
    assert.deepEqual(preview.body.history, { transactions: 1, balance_snapshots: 1 });
    assert.equal(preview.body.can_apply, true);
    assert.equal(previewBackground.length, 0, "the reached preview decision schedules no refresh");

    const dryRunBackground = [];
    const dryRun = await route({
      mode: "dry-run",
      account_ref: account.account_ref,
      from_entity_slug: "household",
      to_entity_slug: "business",
    }, ownerHeaders, {
      bankFeedFetchImpl: fetchImpl,
      waitUntil(promise) { dryRunBackground.push(Promise.resolve(promise)); },
    });
    assert.equal(dryRun.status, 400);
    assert.equal(dryRun.body.code, "invalid_reassignment_mode",
      "the unsupported dry-run mode reached the reassignment mode guard");
    assert.equal(dryRunBackground.length, 0);

    let batches = 0;
    const originalDb = fixture.env.DB;
    fixture.env.DB = { ...originalDb, async batch(statements) {
      batches += 1;
      assert.equal(statements.length, 9, "the apply decision includes the feed obligation in one closed D1 batch");
      assert.equal(statements.filter(statement => /UPDATE fin_obligations/.test(statement.sql)).length, 1);
      return originalDb.batch(statements);
    } };
    const background = [];
    const providerFetchesBeforeApply = state.fetchPaths.length;
    const transactionCountBefore = fixture.first("SELECT COUNT(*) AS n FROM fin_transactions").n;
    const balanceCountBefore = fixture.first("SELECT COUNT(*) AS n FROM fin_balance_snapshots").n;
    let applied;
    try {
      applied = await route({
        mode: "apply",
        request_id: "reviewed-reassignment-0001",
        account_ref: account.account_ref,
        from_entity_slug: "household",
        to_entity_slug: "business",
      }, ownerHeaders, {
        bankFeedFetchImpl: fetchImpl,
        bankFeedNow: state.now,
        waitUntil(promise) { background.push(Promise.resolve(promise)); },
      });
    } finally {
      fixture.env.DB = originalDb;
    }
    assert.equal(batches, 1);
    assert.equal(applied.status, 201);
    assert.equal(applied.body.changed, true);
    assert.deepEqual(applied.body.entity_scope, { entity_slug: "business" });
    assert.equal(background.length, 1, "one committed non-replayed move schedules exactly one refresh");
    await Promise.all(background);
    assert.ok(state.fetchPaths.length > providerFetchesBeforeApply,
      "the scheduled refresh reached the stubbed provider fetch");
    assert.ok(state.fetchPaths.slice(providerFetchesBeforeApply).includes("/transactions/sync"));
    assert.equal(fixture.first("SELECT entity_slug FROM fin_accounts WHERE account_slug=?", account.account_slug).entity_slug, "business");
    assert.equal(fixture.first("SELECT entity_slug FROM plaid_account_entity_assignments WHERE account_ref=?", account.account_ref).entity_slug, "business");
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM owner_activity_events WHERE request_id='reviewed-reassignment-0001'").n, 1);
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM fin_transactions").n, transactionCountBefore,
      "refresh preserves the transaction count");
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM fin_balance_snapshots").n, balanceCountBefore,
      "refresh preserves the balance count");
    assert.equal(fixture.first(
      "SELECT COUNT(*) AS n FROM documents WHERE source='bank_activity' AND entity_slug='business' AND deleted_at IS NULL",
    ).n, 1, "the refreshed searchable document has the new entity scope");
    assert.equal(fixture.first(
      `SELECT COUNT(*) AS n FROM documents d JOIN chunks c ON c.doc_uid=d.doc_uid AND c.chunk_ix=0
        WHERE d.source='bank_activity' AND d.entity_slug='business' AND c.text LIKE '%Business%'`,
    ).n, 1, "the refreshed searchable document names the new owner label");

    const replayBackground = [];
    const providerFetchesBeforeReplay = state.fetchPaths.length;
    const replay = await route({
      mode: "apply",
      request_id: "reviewed-reassignment-0001",
      account_ref: account.account_ref,
      from_entity_slug: "household",
      to_entity_slug: "business",
    }, ownerHeaders, {
      bankFeedFetchImpl: fetchImpl,
      waitUntil(promise) { replayBackground.push(Promise.resolve(promise)); },
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.replayed, true);
    assert.equal(replayBackground.length, 0, "the reached replay decision schedules no refresh");
    assert.equal(state.fetchPaths.length, providerFetchesBeforeReplay);
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM owner_activity_events WHERE request_id='reviewed-reassignment-0001'").n, 1);

    state.page = {
      ...state.page,
      next_cursor: "after-reviewed-move",
      added: [{
        transaction_id: "after-reviewed-move-transaction",
        account_id: "reviewed-move-account",
        amount: "7.00",
        iso_currency_code: "USD",
        date: "2026-08-31",
        pending: false,
        name: "Synthetic post-move fixture",
      }],
    };
    state.now = "2026-08-31T14:00:00.000Z";
    const later = await run();
    assert.equal(later.ok, true, `later sync promotion passes the account containment guard: ${JSON.stringify(later)}`);
    assert.equal(fixture.first(
      "SELECT f.entity_slug FROM fin_transactions t JOIN fin_accounts f ON f.tenant_id=t.tenant_id AND f.account_slug=t.account_slug WHERE t.external_id='after-reviewed-move-transaction'",
    ).entity_slug, "business");
  } finally { fixture.close(); }
});

test("a superseded bank-activity writer cannot restore pre-move scope", async () => {
  const stamp = "2099-01-15T13:00:00.000Z";
  for (const arm of ["serial-control", "assignment-overlap", "scheduled-overlap"]) {
    const { fixture, state, run, assignAll, fetchImpl } = await containmentFixture([`move-generation-${arm}`]);
    let release = null;
    try {
      state.now = stamp;
      await run();
      await assignAll();
      assertReadyPromotion(await run());
      await writeBankActivityDocuments(fixture.env, { metadataChanges: 1, at: stamp });
      const account = fixture.first("SELECT account_ref FROM plaid_account_entity_assignments");
      if (arm !== "scheduled-overlap") {
        fixture.raw("UPDATE plaid_reconciliation SET due_at='2100-01-01T00:00:00.000Z'");
      }

      const originalDb = fixture.env.DB;
      let reached;
      let candidateReads = 0;
      const gate = new Promise((resolve) => { release = resolve; });
      const candidatesCaptured = new Promise((resolve) => { reached = resolve; });
      fixture.env.DB = {
        ...originalDb,
        prepare(sql) {
          const wrap = (statement) => ({
            ...statement,
            bind(...args) { return wrap(statement.bind(...args)); },
            async all() {
              const result = await statement.all();
              if (sql.includes("WITH plaid_accounts AS")) {
                candidateReads += 1;
                if (arm !== "serial-control" && candidateReads === 1) {
                  assert.ok(result.results.length > 0, "the older writer captured a nonempty candidate plan");
                  reached();
                  await gate;
                }
              }
              return result;
            },
          });
          return wrap(originalDb.prepare(sql));
        },
      };

      let olderWriter = null;
      if (arm === "assignment-overlap") {
        olderWriter = refreshBankActivityAfterAccountAssignment(fixture.env, { fetchImpl, now: stamp });
      } else if (arm === "scheduled-overlap") {
        olderWriter = runPlaidFeedSlice(fixture.env, { fetchImpl, now: stamp });
      }
      if (olderWriter) await candidatesCaptured;

      const ownerHeaders = await fixture.ownerHeaders();
      const routeUrl = new URL("https://brain.invalid/api/bank-feed/accounts/reassign");
      const background = [];
      const response = await handleBankFeed(fixture.env, new Request(routeUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...ownerHeaders },
        body: JSON.stringify({
          mode: "apply",
          request_id: `move-generation-request-${arm}`,
          account_ref: account.account_ref,
          from_entity_slug: "household",
          to_entity_slug: "business",
        }),
      }), routeUrl, routeUrl.pathname, {
        bankFeedFetchImpl: fetchImpl,
        bankFeedNow: stamp,
        waitUntil(promise) { background.push(Promise.resolve(promise)); },
      });
      assert.equal(response.status, 201);
      assert.equal(background.length, 1, "the committed move schedules its replacement writer");
      await Promise.all(background);
      assert.equal(fixture.first(
        "SELECT entity_slug FROM documents WHERE source='bank_activity'",
      ).entity_slug, "business", "the post-move writer persisted the new scope");

      if (olderWriter) {
        release();
        release = null;
        await olderWriter;
      }
      assert.equal(fixture.first(
        "SELECT entity_slug FROM documents WHERE source='bank_activity'",
      ).entity_slug, "business", `${arm} cannot restore the captured old scope`);
      assert.equal(fixture.first("SELECT entity_slug FROM fin_accounts").entity_slug, "business");
      assert.equal(fixture.first("SELECT COUNT(*) AS n FROM fin_transactions").n, 1);
      assert.equal(fixture.first("SELECT COUNT(*) AS n FROM fin_balance_snapshots").n, 1);
      assert.equal(candidateReads, arm === "serial-control" ? 1 : 2,
        `${arm} reached the expected writer decision points`);
    } finally {
      if (release) release();
      fixture.close();
    }
  }
});

test("a reassignment refresh failure cannot roll back the committed move or stamp completion", async () => {
  const { fixture, state, run, assignAll, fetchImpl } = await containmentFixture(["refresh-failure-account"]);
  try {
    state.now = "2099-01-15T13:00:00.000Z";
    await run();
    await assignAll();
    assertReadyPromotion(await run());
    await writeBankActivityDocuments(fixture.env, {
      metadataChanges: 1,
      at: "2099-01-15T12:00:00.000Z",
    });
    const account = fixture.first(
      "SELECT a.account_ref,f.account_slug FROM plaid_account_entity_assignments a JOIN fin_accounts f ON f.external_ref=a.provider_account_id AND f.source_feed=('bank-feed:'||a.item_ref)",
    );
    const completeBefore = fixture.first(
      "SELECT last_complete_sweep_at FROM sources WHERE name='bank_activity'",
    ).last_complete_sweep_at;
    assert.equal(completeBefore, "2099-01-15T12:00:00.000Z", "the green setup reached a complete old-scope source");
    const ownerHeaders = await fixture.ownerHeaders();
    const routeUrl = new URL("https://brain.invalid/api/bank-feed/accounts/reassign");
    const background = [];
    const providerFetchesBefore = state.fetchPaths.length;
    const transactionsBefore = fixture.first("SELECT COUNT(*) AS n FROM fin_transactions").n;
    const balancesBefore = fixture.first("SELECT COUNT(*) AS n FROM fin_balance_snapshots").n;
    fixture.control.failOn = /SELECT sync_cursor FROM sources/;
    const response = await handleBankFeed(fixture.env, new Request(routeUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...ownerHeaders },
      body: JSON.stringify({
        mode: "apply",
        request_id: "refresh-failure-reassignment-0001",
        account_ref: account.account_ref,
        from_entity_slug: "household",
        to_entity_slug: "business",
      }),
    }), routeUrl, routeUrl.pathname, {
      bankFeedNow: state.now,
      bankFeedFetchImpl: fetchImpl,
      waitUntil(promise) { background.push(Promise.resolve(promise)); },
    });
    assert.equal(response.status, 201, "the committed move response succeeds before refresh completion");
    assert.equal((await response.json()).changed, true);
    assert.equal(background.length, 1);
    await Promise.all(background);
    assert.ok(state.fetchPaths.length > providerFetchesBefore,
      "the failing refresh reached the stubbed provider boundary");
    assert.equal(fixture.first(
      "SELECT entity_slug FROM fin_accounts WHERE account_slug=?", account.account_slug,
    ).entity_slug, "business");
    const marker = fixture.first(
      "SELECT state,reason FROM plaid_reconciliation WHERE item_ref='item-sandbox-1'",
    );
    assert.ok(marker, "the refresh restart marker remains after failure");
    assert.notEqual(marker.state, "complete");
    const source = fixture.first(
      "SELECT status,last_complete_sweep_at FROM sources WHERE name='bank_activity'",
    );
    assert.equal(source.status, "indexing", "the failed writer leaves visible refresh debt");
    assert.equal(source.last_complete_sweep_at, null, "the failed refresh clears the stale complete stamp");
    assert.equal(fixture.first(
      "SELECT entity_slug FROM documents WHERE source='bank_activity'",
    ).entity_slug, "household", "the injected writer failure preserved the old document for the retry probe");

    fixture.control.failOn = null;
    const retry = await runPlaidFeedSlice(fixture.env, { fetchImpl, now: state.now });
    assert.equal(retry.bank_activity.outcome, "ran", "the next scheduled pass consumes document refresh debt");
    assert.equal(retry.bank_activity.complete_sweep, true);
    assert.equal(fixture.first(
      "SELECT entity_slug FROM documents WHERE source='bank_activity'",
    ).entity_slug, "business");
    const recoveredSource = fixture.first(
      "SELECT status,last_complete_sweep_at FROM sources WHERE name='bank_activity'",
    );
    assert.equal(recoveredSource.status, "ready");
    assert.equal(recoveredSource.last_complete_sweep_at, state.now);
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM fin_transactions").n, transactionsBefore);
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM fin_balance_snapshots").n, balancesBefore);
  } finally { fixture.close(); }
});

test("reviewed Plaid reassignment refuses invalid target, changed scope, period closes, and QBO reconciliation", async () => {
  for (const blocker of ["target-closed", "target-unowned", "scope", "period-close", "reconciliation"]) {
    const { fixture, run, assignAll } = await containmentFixture([`reviewed-refusal-${blocker}`]);
    try {
      await run();
      await assignAll();
      assertReadyPromotion(await run());
      const account = fixture.first(
        "SELECT a.account_ref,f.account_slug FROM plaid_account_entity_assignments a JOIN fin_accounts f ON f.external_ref=a.provider_account_id AND f.source_feed=('bank-feed:'||a.item_ref)",
      );
      if (blocker === "target-closed") {
        fixture.raw("UPDATE fin_entities SET status='closed' WHERE entity_slug='business'");
      } else if (blocker === "target-unowned") {
        fixture.raw("UPDATE fin_entities SET relationship='counterparty' WHERE entity_slug='business'");
      } else if (blocker === "scope") {
        fixture.raw("UPDATE fin_accounts SET entity_slug='business' WHERE account_slug=?", account.account_slug);
      } else if (blocker === "period-close") {
        fixture.raw(
          `INSERT INTO fin_period_closes
             (close_id,tenant_id,entity_slug,period_start,period_end,status,evidence_state,
              acknowledged_incomplete,evidence_json,accepted_at,updated_at)
           VALUES ('close-fixture','primary','business','2026-08-01','2026-08-31','accepted',
                   'complete',0,'{}','2026-09-01','2026-09-01')`,
        );
      } else {
        fixture.raw(
          `INSERT INTO fin_reconciliations
             (tenant_id,reconciliation_uid,entity_slug,account_slug,measure,state,delta_minor,
              tolerance_minor,currency,computed_at,recorded_at)
           VALUES ('primary','reconciliation-fixture','household',?,'closing_balance','matched',
                   0,0,'USD','2026-09-01','2026-09-01')`,
          account.account_slug,
        );
        fixture.raw(
          `INSERT INTO fin_reconciliation_claims
             (tenant_id,claim_uid,reconciliation_uid,label,amount_minor,currency,as_of,
              provenance,source_feed,basis_state,recorded_at)
           VALUES ('primary','qbo-claim-fixture','reconciliation-fixture','QuickBooks present-record reference',
                   100,'USD','2026-08-31','derived','quickbooks','proposed','2026-09-01')`,
        );
      }
      const expectedCode = blocker === "target-closed"
        ? "entity_not_found"
        : blocker === "target-unowned"
          ? "entity_not_owned"
          : blocker === "scope"
        ? "bank_account_reassignment_scope_changed"
        : blocker === "period-close"
          ? "bank_account_reassignment_period_closed"
          : "bank_account_reassignment_reconciled";
      const sqlBefore = fixture.seen.sql.length;
      const ownerHeaders = await fixture.ownerHeaders();
      const routeUrl = new URL("https://brain.invalid/api/bank-feed/accounts/reassign");
      const background = [];
      const response = await handleBankFeed(fixture.env, new Request(routeUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...ownerHeaders },
        body: JSON.stringify({
          mode: "preview",
          account_ref: account.account_ref,
          from_entity_slug: "household",
          to_entity_slug: "business",
        }),
      }), routeUrl, routeUrl.pathname, {
        bankFeedFetchImpl: async () => {
          throw new Error("a refused move reached the provider boundary");
        },
        waitUntil(promise) { background.push(Promise.resolve(promise)); },
      });
      assert.equal(response.status >= 400, true);
      assert.equal((await response.json()).code, expectedCode);
      assert.ok(fixture.seen.sql.length > sqlBefore, `${blocker} reached the database decision point`);
      assert.equal(background.length, 0, `${blocker} refusal schedules no refresh`);
      assert.equal(fixture.first("SELECT COUNT(*) AS n FROM owner_action_requests WHERE action_type='plaid_account_entity_reassignment'").n, 0);
    } finally { fixture.close(); }
  }
});

test("reviewed Plaid reassignment remains atomic when sync promotion wins the race", async () => {
  const { fixture, state, run, assignAll } = await containmentFixture(["reviewed-promotion-race"]);
  try {
    await run();
    await assignAll();
    assertReadyPromotion(await run());
    const account = fixture.first(
      "SELECT a.account_ref,f.account_slug FROM plaid_account_entity_assignments a JOIN fin_accounts f ON f.external_ref=a.provider_account_id AND f.source_feed=('bank-feed:'||a.item_ref)",
    );
    state.now = "2026-08-31T14:00:00.000Z";
    state.page = {
      ...state.page,
      next_cursor: "promotion-race-complete",
      added: [{
        transaction_id: "promotion-race-transaction",
        account_id: "reviewed-promotion-race",
        amount: "9.00",
        iso_currency_code: "USD",
        date: "2026-08-31",
        pending: false,
        name: "Synthetic promotion race fixture",
      }],
    };
    const originalDb = fixture.env.DB;
    let promoted = false;
    const wrapper = { ...originalDb, async batch(statements) {
      const isReassignment = statements.some((statement) => statement.sql.includes("reassignment_guard"));
      if (isReassignment && !promoted) {
        fixture.env.DB = originalDb;
        try {
          const result = await run();
          assert.equal(result.ok, true);
          promoted = true;
        } finally {
          fixture.env.DB = wrapper;
        }
      }
      return originalDb.batch(statements);
    } };
    fixture.env.DB = wrapper;
    try {
      const applied = await reassignPlaidAccountEntity(fixture.env, {
        mode: "apply",
        request_id: "reviewed-promotion-race-0001",
        account_ref: account.account_ref,
        from_entity_slug: "household",
        to_entity_slug: "business",
      }, { now: "2026-08-31T14:01:00.000Z" });
      assert.equal(applied.status, 201);
    } finally {
      fixture.env.DB = originalDb;
    }
    assert.equal(promoted, true, "the sync promotion reached its transactional decision before the move batch");
    assert.equal(fixture.first("SELECT entity_slug FROM fin_accounts WHERE account_slug=?", account.account_slug).entity_slug, "business");
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM fin_transactions WHERE external_id='promotion-race-transaction'").n, 1);
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM owner_action_requests WHERE request_id='reviewed-promotion-race-0001'").n, 1);
  } finally { fixture.close(); }
});

test("reviewed Plaid reassignment apply closes a promotion race instead of partially moving history", async () => {
  const { fixture, run, assignAll } = await containmentFixture(["reviewed-race-account"]);
  try {
    await run();
    await assignAll();
    assertReadyPromotion(await run());
    const account = fixture.first(
      "SELECT a.account_ref,f.account_slug FROM plaid_account_entity_assignments a JOIN fin_accounts f ON f.external_ref=a.provider_account_id AND f.source_feed=('bank-feed:'||a.item_ref)",
    );
    const originalDb = fixture.env.DB;
    let raced = false;
    fixture.env.DB = { ...originalDb, async batch(statements) {
      if (!raced) {
        raced = true;
        fixture.raw("UPDATE plaid_account_entity_assignments SET entity_slug='business' WHERE account_ref=?", account.account_ref);
      }
      return originalDb.batch(statements);
    } };
    try {
      await assert.rejects(reassignPlaidAccountEntity(fixture.env, {
        mode: "apply",
        request_id: "reviewed-race-request-0001",
        account_ref: account.account_ref,
        from_entity_slug: "household",
        to_entity_slug: "business",
      }), (error) => error.code === "bank_account_reassignment_scope_changed");
    } finally {
      fixture.env.DB = originalDb;
    }
    assert.equal(raced, true, "the negative test reached the in-batch race guard");
    assert.equal(fixture.first("SELECT entity_slug FROM fin_accounts WHERE account_slug=?", account.account_slug).entity_slug, "household");
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM owner_action_requests WHERE request_id='reviewed-race-request-0001'").n, 0);
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM owner_activity_events WHERE request_id='reviewed-race-request-0001'").n, 0);
  } finally { fixture.close(); }
});

test("Plaid assignment guard also catches a first balance that races the owner preflight", async () => {
  const { fixture, run, assignAll } = await containmentFixture(["balance-race"], { added: [] });
  try {
    await run(); await assignAll(); assertReadyPromotion(await run());
    const snapshot = { ...fixture.first("SELECT * FROM fin_balance_snapshots") };
    fixture.raw("DELETE FROM fin_balance_snapshots");
    const originalDb = fixture.env.DB;
    let inserted = false;
    fixture.env.DB = { ...originalDb, async batch(statements) {
      if (!inserted) {
        inserted = true;
        fixture.raw(`INSERT INTO fin_balance_snapshots
          (tenant_id,account_slug,as_of_date,current_minor,currency,provenance,source_feed,basis_state,recorded_at)
          VALUES ('primary',?,?,?,'USD','feed','bank-feed:item-sandbox-1','confirmed',?)`,
        snapshot.account_slug, snapshot.as_of_date, snapshot.current_minor, snapshot.recorded_at);
      }
      return originalDb.batch(statements);
    } };
    const { assignPlaidAccountEntity } = await import("../src/lib/plaid-account-entities.js");
    try {
      await assert.rejects(assignPlaidAccountEntity(fixture.env, {
        request_id: "balance-race-reassignment-0001",
        account_ref: fixture.first("SELECT account_ref FROM plaid_account_entity_assignments").account_ref,
        entity_slug: "business",
      }), error => error.code === "bank_account_reassignment_requires_review");
    } finally { fixture.env.DB = originalDb; }
    assert.equal(inserted, true);
    assert.equal(fixture.first("SELECT entity_slug FROM fin_accounts").entity_slug, "household");
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM owner_action_requests WHERE request_id='balance-race-reassignment-0001'").n, 0);
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM fin_balance_snapshots").n, 1);
  } finally { fixture.close(); }
});

test("two banks keep separate balances and cursors and reconcile transfers across owned accounts", async () => {
  const fixture = await createProductFixture({ env: {
    BANK_FEED_PROVIDER: "plaid", BANK_FEED_ENV: "sandbox",
    BANK_FEED_CLIENT_ID: "fixture-client-id", BANK_FEED_SECRET: "fixture-secret",
    BANK_FEED_WRAPPING_KEY_V2: `v2.${"A".repeat(43)}`,
  } });
  const previousFetch = globalThis.fetch;
  const states = [
    { item: "multi-bank-alpha", institution: "fixture-institution-alpha", phase: 0, accounts: [
      { id: "alpha-household", entity: "household", mask: "3101", currency: "USD", current: "2000.25", minor: 200025, type: "depository", subtype: "checking" },
      { id: "alpha-company", entity: "company-alpha", mask: "3102", currency: "USD", current: "4000.50", minor: 400050, type: "depository", subtype: "checking" },
    ] },
    { item: "multi-bank-beta", institution: "fixture-institution-beta", phase: 0, accounts: [
      { id: "beta-company", entity: "company-beta", mask: "4201", currency: "JPY", current: "3500", minor: 3500, type: "depository", subtype: "savings" },
      { id: "beta-household-credit", entity: "household", mask: "4202", currency: "USD", current: "-90.50", minor: -9050, type: "credit", subtype: "credit card" },
      { id: "beta-household-savings", entity: "household", mask: "4203", currency: "USD", current: "500.00", minor: 50000, type: "depository", subtype: "savings" },
    ] },
  ];
  const providerCalls = [];
  const fetchImpl = async (url, init) => {
    const path = new URL(url).pathname;
    const body = JSON.parse(init.body);
    if (path === "/link/token/create") return jsonResponse({ link_token: "link-multi-bank", expiration: "2099-01-01T00:00:00.000Z" });
    if (path === "/item/public_token/exchange") {
      const state = states.find(row => body.public_token === `public-${row.item}`);
      assert.ok(state);
      return jsonResponse({ item_id: state.item, access_token: `access-${state.item}` });
    }
    const state = states.find(row => body.access_token === `access-${row.item}`);
    assert.ok(state, `unrecognized synthetic call ${path}`);
    providerCalls.push({ item: state.item, path, cursor: body.cursor ?? null });
    if (path === "/accounts/get") return jsonResponse({ accounts: state.accounts.map(account => ({
      account_id: account.id, name: `Synthetic ${account.id}`, mask: account.mask,
      type: account.type, subtype: account.subtype,
      balances: { current: account.current, available: null, iso_currency_code: account.currency },
    })) });
    assert.equal(path, "/transactions/sync");
    const transaction = (account, suffix, date) => ({
      transaction_id: `${account.id}-${suffix}`, account_id: account.id, amount: account.currency === "JPY" ? "100" : "12.50",
      iso_currency_code: account.currency, date, pending: false, name: "Synthetic multi-bank expense",
    });
    const outgoing = state === states[0];
    const primary = outgoing ? "TRANSFER_OUT" : "TRANSFER_IN";
    const transfer = {
      transaction_id: outgoing ? "between-banks-debit" : "between-banks-credit",
      account_id: outgoing ? "alpha-household" : "beta-household-savings",
      amount: outgoing ? 123.45 : -123.45, iso_currency_code: "USD", pending: false,
      date: outgoing ? "2026-08-10" : "2026-08-11", name: "Transfer", merchant_name: null,
      original_description: outgoing ? "Online Banking XFER to SAV ...4203 Ref #A12B5"
        : "Wire Transfer from CHK ...3101 on 8/11/26 Ref #WT49C",
      payment_channel: outgoing ? "online" : "other",
      personal_finance_category: { primary, detailed: primary + "_ACCOUNT_TRANSFER" },
    };
    return jsonResponse({
      added: state.phase === 0 ? [...state.accounts.map(account => transaction(account, "original", "2024-02-03")), transfer]
        : [transaction(state.accounts[1], "incremental", "2026-08-30")],
      modified: [], removed: state.phase === 0 ? [] : [{ transaction_id: `${state.accounts[0].id}-original` }],
      next_cursor: `${state.item}-cursor-${state.phase}`, has_more: false,
      transactions_update_status: "HISTORICAL_UPDATE_COMPLETE",
    });
  };
  const drain = async () => {
    while (fixture.waitUntil.length) await Promise.all(fixture.waitUntil.splice(0));
  };
  try {
    for (const [slug, label] of [["household", "Household"], ["company-alpha", "Company Alpha"], ["company-beta", "Company Beta"]]) seedOwnedEntity(fixture, slug, label);
    fixture.raw("UPDATE fin_entities SET kind='household' WHERE entity_slug='household'");
    globalThis.fetch = fetchImpl;
    const owner = await fixture.ownerHeaders();
    for (const state of states) {
      const linked = await fixture.post("/api/bank-feed/link-token", { request_id: `connect-${state.item}`, mode: "connect" }, owner);
      assert.equal(linked.status, 200);
      const link = await linked.json();
      const exchanged = await fixture.post("/api/bank-feed/exchange", {
        session_ref: link.session_ref, public_token: `public-${state.item}`,
        institution_ref: state.institution, institution_label: `Synthetic ${state.item}`,
        accounts: state.accounts.map(account => ({ id: account.id, name: `Synthetic ${account.id}`, mask: account.mask })),
      }, owner);
      assert.equal(exchanged.status, 200);
      await drain();
    }
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM bank_feed_items").n, 2);
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM plaid_account_entity_assignments WHERE entity_slug IS NULL").n, 5);
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM fin_accounts").n, 0);
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM fin_transactions").n, 0);
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM bank_feed_items WHERE cursor IS NULL").n, 2);
    const accounts = states.flatMap(state => state.accounts);
    for (const [index, account] of accounts.entries()) {
      const assigned = await fixture.post("/api/bank-feed/accounts/assign", {
        request_id: `multi-bank-owner-choice-${index}`,
        account_ref: fixture.first("SELECT account_ref FROM plaid_account_entity_assignments WHERE provider_account_id=?", account.id).account_ref,
        entity_slug: account.entity,
      }, owner);
      assert.equal(assigned.status, 201);
      await drain();
      if (index < accounts.length - 1) assert.equal(fixture.first("SELECT COUNT(*) AS n FROM fin_transactions").n, 0);
    }
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM fin_accounts").n, 5);
    assert.equal(fixture.first("SELECT COUNT(DISTINCT account_slug) AS n FROM fin_accounts").n, 5);
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM fin_transactions").n, 7);
    const crossBank = await queryMoney(fixture.env, {
      sql: "SELECT amount_minor, income_minor, transfer_basis FROM txn WHERE txn_uid='plaid:between-banks-credit'",
    });
    assert.deepEqual(crossBank.rows.map(row => [row.amount_minor, row.income_minor, row.transfer_basis]),
      [[12345, 0, "plaid_transfer_endpoint"]]);
    for (const state of states) {
      assert.equal(fixture.first("SELECT cursor FROM bank_feed_items WHERE item_ref=?", state.item).cursor, `${state.item}-cursor-0`);
      for (const account of state.accounts) {
        const ledger = fixture.first(`SELECT f.entity_slug,f.currency,f.balance_role,b.current_minor,b.available_minor
          FROM fin_accounts f JOIN fin_balance_snapshots b ON b.tenant_id=f.tenant_id AND b.account_slug=f.account_slug
          WHERE f.source_feed=? AND f.external_ref=?`, `bank-feed:${state.item}`, account.id);
        assert.deepEqual({ ...ledger }, { entity_slug: account.entity, currency: account.currency,
          balance_role: account.type === "credit" ? "liability" : "asset", current_minor: account.minor, available_minor: null });
      }
    }
    const betaBefore = fixture.rows("SELECT * FROM fin_transactions WHERE source_feed='bank-feed:multi-bank-beta' ORDER BY txn_uid").map(row => ({ ...row }));
    const betaBalancesBefore = fixture.rows("SELECT * FROM fin_balance_snapshots WHERE source_feed='bank-feed:multi-bank-beta' ORDER BY account_slug").map(row => ({ ...row }));
    states[0].phase = 1;
    states[0].accounts[1].current = "4100.50";
    const next = await syncPlaidItem(fixture.env, states[0].item, { fetchImpl, now: new Date(Date.now() + 60_000).toISOString() });
    assert.equal(next.ok, true);
    assert.equal(fixture.first("SELECT cursor FROM bank_feed_items WHERE item_ref='multi-bank-alpha'").cursor, "multi-bank-alpha-cursor-1");
    assert.equal(fixture.first("SELECT cursor FROM bank_feed_items WHERE item_ref='multi-bank-beta'").cursor, "multi-bank-beta-cursor-0");
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM fin_transactions WHERE source_feed='bank-feed:multi-bank-alpha' AND removed_at IS NOT NULL").n, 1);
    assert.deepEqual(fixture.rows("SELECT * FROM fin_transactions WHERE source_feed='bank-feed:multi-bank-beta' ORDER BY txn_uid").map(row => ({ ...row })), betaBefore);
    assert.deepEqual(fixture.rows("SELECT * FROM fin_balance_snapshots WHERE source_feed='bank-feed:multi-bank-beta' ORDER BY account_slug").map(row => ({ ...row })), betaBalancesBefore);
    assert.equal(fixture.first("SELECT current_minor FROM fin_balance_snapshots WHERE account_slug=(SELECT account_slug FROM fin_accounts WHERE external_ref='alpha-company') ORDER BY recorded_at DESC LIMIT 1").current_minor, 410050);
    assert.equal(fixture.first("SELECT covered_from FROM fin_account_coverage WHERE account_slug=(SELECT account_slug FROM fin_accounts WHERE external_ref='alpha-company')").covered_from, "2024-02-03");
    assert.deepEqual(providerCalls.filter(call => call.path === "/transactions/sync").map(call => [call.item, call.cursor]),
      [["multi-bank-alpha", null], ["multi-bank-beta", null], ["multi-bank-alpha", "multi-bank-alpha-cursor-0"]]);
  } finally { globalThis.fetch = previousFetch; fixture.close(); }
});


test("completed empty provider history records its requested start and remains bounded on replay", async () => {
  const { fixture, state, run, assignAll } = await containmentFixture(["empty-coverage"], { added: [] });
  try {
    await run(); await assignAll(); assertReadyPromotion(await run());
    // A resumed promotion is pending until a fresh fetch proves no newer work.
    state.page = { ...state.page, next_cursor: "empty-coverage-fresh" };
    assert.equal((await run()).ok, true);
    const proof = fixture.first("SELECT requested_days,queued_at,state,provider_history_state FROM bank_feed_backfill");
    assert.equal(proof.state, "complete");
    assert.equal(proof.provider_history_state, "HISTORICAL_UPDATE_COMPLETE");
    assert.equal(fixture.first("SELECT COUNT(*) n FROM fin_transactions").n, 0);
    const start = new Date(Date.parse(proof.queued_at) - (proof.requested_days - 1) * 86400000).toISOString().slice(0, 10);
    const coverage = fixture.first("SELECT coverage_status,covered_from,covered_to FROM fin_account_coverage");
    assert.deepEqual({ ...coverage }, { coverage_status: "complete", covered_from: start, covered_to: "2026-08-30" });
    state.now = "2026-09-01T12:00:00.000Z";
    state.page = { ...state.page, next_cursor: "empty-coverage-later" };
    const later = await run();
    assert.equal(later.ok, true, String(later.code));
    assert.equal(fixture.first("SELECT covered_from FROM fin_account_coverage").covered_from, start);
  } finally { fixture.close(); }
});


for (const arm of ["partial-provider", "missing-request"]) test(`empty history does not infer coverage: ${arm}`, async () => {
  const { fixture, state, run, assignAll } = await containmentFixture(["empty-refusal"], { added: [] });
  try {
    await run(); await assignAll(); assertReadyPromotion(await run());
    state.page = { ...state.page, next_cursor: "empty-control" };
    assert.equal((await run()).ok, true);
    assert.equal(fixture.first("SELECT coverage_status FROM fin_account_coverage").coverage_status, "complete", "green provider completion control");
    fixture.raw("DELETE FROM fin_account_coverage");
    if (arm === "missing-request") fixture.raw("DELETE FROM bank_feed_backfill");
    else {
      fixture.raw("UPDATE bank_feed_backfill SET state='running',provider_history_state='INITIAL_UPDATE_COMPLETE'");
      state.page.transactions_update_status = "INITIAL_UPDATE_COMPLETE";
    }
    state.page.next_cursor = "empty-refusal";
    const before = state.fetchPaths.length;
    const receipt = await run();
    assert.equal(receipt.ok, arm === "missing-request");
    assert.equal(receipt.status, arm === "missing-request" ? "complete" : "partial");
    assert.equal(receipt.promoted, true);
    assert.ok(state.fetchPaths.slice(before).includes("/transactions/sync"), "provider decision reached");
    const row = fixture.first("SELECT coverage_status,covered_from FROM fin_account_coverage");
    assert.equal(row.coverage_status, "missing"); assert.equal(row.covered_from, null);
  } finally { fixture.close(); }
});

test("resuming an owner hold before page one keeps history paused until assignment", async () => {
  const fixture = await createProductFixture({ env: {
    BANK_FEED_PROVIDER: "plaid", BANK_FEED_ENV: "sandbox", BRAIN_NAME: "Example",
    BANK_FEED_CLIENT_ID: "fixture-client", BANK_FEED_SECRET: "fixture",
    BANK_FEED_WRAPPING_KEY_V2: "v2." + Buffer.alloc(32, 7).toString("base64url"),
  } });
  try {
    const provider = new PlaidSandboxFake();
    const now = "2026-08-30T13:00:00.000Z";
    const { fetchImpl } = await connectAndStagePlaidItem(fixture, provider, now, "fixture-owner-wait-0001");
    // Only discovery has completed. No transaction page has been accepted.
    fixture.raw("DELETE FROM plaid_sync_stage_transactions");
    fixture.raw(`UPDATE plaid_sync_windows SET state='staging', next_page_index=0,
      resume_cursor=original_cursor, added_count=0, modified_count=0, removed_count=0, cursor_history_json='[]'`);
    assert.equal(fixture.first("SELECT reason FROM plaid_reconciliation").reason, "assignment_wait");
    const calls = provider.count("/transactions/sync");
    const resume = () => syncPlaidItem(fixture.env, "item-sandbox-1", { now, fetchImpl });
    const held = await resume();
    assert.equal(held.status, "assignment_required");
    assert.equal(held.assignments_remaining, 1);
    assert.equal(held.cursor_advanced, false);
    assert.equal(provider.count("/transactions/sync"), calls);
    seedOwnedEntity(fixture, "fixture-owner", "Example Owner");
    fixture.raw("UPDATE plaid_account_entity_assignments SET entity_slug='fixture-owner', assigned_at=?", now);
    await resume();
    assert.ok(provider.count("/transactions/sync") > calls);
  } finally { fixture.close(); }
});
