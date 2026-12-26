import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import {
  createProductFixture,
  seedOwnedEntity,
} from "./product-contract-fixture.mjs";
import {
  completePlaidLink,
  createPlaidLinkToken,
  runPlaidFeedSlice,
} from "../src/lib/plaid-bank-feed.js";
import { refreshBankActivityAfterAccountAssignment } from "../src/lib/bank-feed.js";
import {
  BANK_ACTIVITY_DOCUMENT_CAP,
  writeBankActivityDocuments,
} from "../src/lib/bank-activity-doc.js";
import { coverageGapReport, freshnessReport } from "../src/lib/store-d1.js";
import { readOwnerDocumentPage } from "../src/lib/mcp-endpoint.js";
import setupTestOwner from "../../machine-prep/setup-exe/visual/source/setup-exe/setup-test-owner.js";
import leadTransport from "../../machine-prep/setup-exe/visual/tests/fixtures/answer-figure-lead-transport.cjs";

const ORIGIN = "https://brain.invalid";
const PRIMARY_ENTITY = "mesa-coffee";
const SECONDARY_ENTITY = "desert-books";

const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "Content-Type": "application/json" },
});

function settlingVectorize() {
  const stored = new Map();
  let mutation = 0;
  const receipt = () => ({ mutationId: `fixture-mutation-${mutation += 1}` });
  return {
    async query() { return { matches: [] }; },
    async upsert(rows) {
      for (const row of rows) stored.set(row.id, row);
      return receipt();
    },
    async deleteByIds(ids) {
      for (const id of ids) stored.delete(id);
      return receipt();
    },
    async getByIds(ids) {
      return ids.map((id) => stored.get(id)).filter(Boolean);
    },
    async describe() {
      return {
        vectorCount: stored.size,
        processedUpToMutation: mutation ? `fixture-mutation-${mutation}` : null,
      };
    },
  };
}

class BankActivityPlaidFake {
  constructor() {
    this.incremental = [];
    this.calls = [];
    this.cursor = 1;
  }

  queue(kind) {
    this.incremental.push(kind);
  }

  accounts() {
    return [
      {
        account_id: "account-checking-fixture",
        name: "Everyday checking",
        mask: "0042",
        type: "depository",
        subtype: "checking",
        balances: { current: "1200.25", available: "1100.00", iso_currency_code: "USD" },
      },
      {
        account_id: "account-card-fixture",
        name: "Everyday card",
        mask: "1177",
        type: "credit",
        subtype: "credit card",
        balances: { current: "315.20", available: "4684.80", iso_currency_code: "USD" },
      },
      {
        account_id: "account-retirement-fixture",
        name: "401k fixture",
        mask: "9001",
        type: "investment",
        subtype: "401k",
        balances: { current: "23631.9805", available: null, iso_currency_code: "USD" },
      },
    ];
  }

  initialTransactions() {
    return this.accounts().flatMap((account, accountIndex) => [
      {
        transaction_id: `september-${accountIndex}`,
        account_id: account.account_id,
        amount: accountIndex === 0 ? "-25.00" : "12.50",
        iso_currency_code: "USD",
        date: "2026-09-18",
        pending: false,
        name: accountIndex === 1 ? "Fixture card payment" : "Fixture Bakery Supply",
        merchant_name: accountIndex === 1 ? null : "Fixture Bakery Supply",
      },
      {
        transaction_id: `october-${accountIndex}`,
        account_id: account.account_id,
        amount: accountIndex === 2 ? "4.005" : "8.25",
        iso_currency_code: "USD",
        date: "2026-10-02",
        pending: false,
        name: "Sample Utility Co",
        merchant_name: "Sample Utility Co",
      },
    ]).concat({
      transaction_id: "pending-fixture",
      account_id: "account-checking-fixture",
      amount: "19.99",
      iso_currency_code: "USD",
      date: "2026-10-03",
      pending: true,
      name: "Pending fixture line",
    });
  }

  incrementalPage(kind) {
    const added = [];
    const removed = [];
    if (kind === "new") {
      added.push({
        transaction_id: `new-fixture-${this.cursor}`,
        account_id: "account-checking-fixture",
        amount: "6.75",
        iso_currency_code: "USD",
        date: "2026-10-04",
        pending: false,
        name: "Fixture Bakery Supply",
        merchant_name: "Fixture Bakery Supply",
      });
    }
    if (kind === "remove") removed.push({ transaction_id: "september-0" });
    return { added, modified: [], removed };
  }

  async fetch(input, init = {}) {
    const path = new URL(String(input)).pathname;
    const body = JSON.parse(String(init.body || "{}"));
    this.calls.push(path);
    if (path === "/link/token/create") {
      return jsonResponse({
        link_token: "link-sandbox-bank-activity",
        expiration: "2099-10-05T00:00:00.000Z",
      });
    }
    if (path === "/item/public_token/exchange") {
      assert.equal(body.public_token, "public-sandbox-bank-activity");
      return jsonResponse({ item_id: "item-bank-activity", access_token: "access-bank-activity" });
    }
    if (path === "/accounts/get") return jsonResponse({ accounts: this.accounts() });
    if (path === "/transactions/sync") {
      if (!body.cursor) {
        return jsonResponse({
          added: this.initialTransactions(),
          modified: [],
          removed: [],
          next_cursor: "cursor-bank-activity-1",
          has_more: false,
          transactions_update_status: "HISTORICAL_UPDATE_COMPLETE",
        });
      }
      const kind = this.incremental.shift() || "empty";
      const page = this.incrementalPage(kind);
      this.cursor += 1;
      return jsonResponse({
        ...page,
        next_cursor: `cursor-bank-activity-${this.cursor}`,
        has_more: false,
        transactions_update_status: "HISTORICAL_UPDATE_COMPLETE",
      });
    }
    throw new Error(`unexpected provider path ${path}`);
  }
}

async function newFixture() {
  const fixture = await createProductFixture({
    env: {
      VECTORIZE: settlingVectorize(),
      BANK_FEED_PROVIDER: "plaid",
      BANK_FEED_ENV: "sandbox",
      BANK_FEED_CLIENT_ID: "fixture-client-id",
      BANK_FEED_SECRET: "fixture-secret",
      BANK_FEED_WRAPPING_KEY_V2: `v2.${"A".repeat(43)}`,
      BANK_FEED_RECONCILE_MINUTES: "15",
      BRAIN_NAME: "Synthetic Contract Brain",
    },
  });
  seedOwnedEntity(fixture, PRIMARY_ENTITY, "Primary fixture entity");
  seedOwnedEntity(fixture, SECONDARY_ENTITY, "Secondary fixture entity");
  return fixture;
}

async function prepareBlocked(fixture, provider) {
  const fetchImpl = provider.fetch.bind(provider);
  const stamp = "2026-10-05T12:00:00.000Z";
  const link = await createPlaidLinkToken(fixture.env, {
    url: `${ORIGIN}/app/connect/bank`,
    sessionRef: "bank-activity-link-request",
    fetchImpl,
    now: stamp,
  });
  await completePlaidLink(fixture.env, {
    sessionRef: link.session_ref,
    publicToken: "public-sandbox-bank-activity",
    institutionRef: "ins_bank_activity",
    institutionLabel: "Synthetic Fixture Bank",
    fetchImpl,
    now: stamp,
  });
  fixture.raw(
    "UPDATE plaid_reconciliation SET due_at='2000-01-01T00:00:00.000Z' WHERE item_ref='item-bank-activity'",
  );
  return runPlaidFeedSlice(fixture.env, { fetchImpl, now: stamp });
}

function assignDirectly(fixture) {
  const rows = fixture.rows(
    "SELECT provider_account_id FROM plaid_account_entity_assignments ORDER BY provider_account_id",
  );
  for (const row of rows) {
    const entity = row.provider_account_id.includes("retirement") ? SECONDARY_ENTITY : PRIMARY_ENTITY;
    fixture.raw(
      `UPDATE plaid_account_entity_assignments
          SET entity_slug=?,assigned_at='2026-10-05T12:05:00.000Z',updated_at='2026-10-05T12:05:00.000Z'
        WHERE provider_account_id=?`,
      entity,
      row.provider_account_id,
    );
  }
  fixture.raw(
    "UPDATE plaid_reconciliation SET due_at='2000-01-01T00:00:00.000Z' WHERE item_ref='item-bank-activity'",
  );
}

async function runScheduled(fixture) {
  let work = null;
  await fixture.worker.scheduled({}, fixture.env, {
    waitUntil(promise) { work = promise; },
  });
  assert.ok(work, "the real scheduled handler must register its work");
  await work;
}

async function ownerPost(fixture, path, body) {
  return fixture.post(path, body, await fixture.ownerHeaders());
}

async function ownerGet(fixture, path) {
  return fixture.worker.fetch(new Request(`${ORIGIN}${path}`, {
    headers: { "X-Admin-Key": fixture.env.ADMIN_KEY },
  }), fixture.env, { waitUntil() {}, passThroughOnException() {} });
}

async function search(fixture, body) {
  const response = await fixture.post(
    "/api/rag/unified",
    { limit: 20, rerank: false, ...body },
    { "X-Admin-Key": fixture.env.ADMIN_KEY },
  );
  if (response.status !== 200) assert.fail(await response.text());
  return response.json();
}

async function drain(fixture) {
  const response = await fixture.post(
    "/api/admin/brain/drain",
    {},
    { "X-Admin-Key": fixture.env.ADMIN_KEY },
  );
  if (response.status !== 200) assert.fail(await response.text());
  assert.equal(fixture.first("SELECT COUNT(*) AS n FROM vector_outbox").n, 0);
}

async function promotedFixture(provider = new BankActivityPlaidFake()) {
  const fixture = await newFixture();
  const control = await prepareBlocked(fixture, provider);
  assert.equal(control.bank_activity.decision, "promotion_gate_checked");
  assert.equal(control.bank_activity.outcome, "no_committed_promotion");
  assert.equal(fixture.first("SELECT COUNT(*) AS n FROM documents WHERE source='bank_activity'").n, 0);
  assignDirectly(fixture);
  const previousFetch = globalThis.fetch;
  globalThis.fetch = provider.fetch.bind(provider);
  try {
    await runScheduled(fixture);
  } finally {
    globalThis.fetch = previousFetch;
  }
  assert.equal(fixture.first("SELECT COUNT(*) AS n FROM documents WHERE source='bank_activity'").n, 6);
  return { fixture, provider };
}

test("a money fallback excludes retained bank summaries from the other Plaid environment", async () => {
  const { fixture } = await promotedFixture();
  try {
    fixture.env.BANK_FEED_ENV = "production";
    const q = "What did I spend at Fixture Bakery Supply in September 2026?";
    const source = "bank_activity";
    const discovered = await search(fixture, { q, source });
    assert.ok(discovered.results.some(row => row.source === source), "generic search found the saved summaries");
    assert.match(JSON.stringify(discovered.results), /12\.50/, "a saved summary contains the Sandbox figure");
    const response = await ownerPost(fixture, "/api/rag/think", { q, source });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.ok(result.gaps.some(gap => gap.type === "derived_bank_activity_omitted"), "the money fallback reached a retained summary");
    assert.deepEqual(result.results, []);
    assert.deepEqual(result.citations, []);
    assert.doesNotMatch(result.answer, /12\.50/);
  } finally {
    fixture.close();
  }
});

test("one requested bank activity row is backed by a unique current posting in the saved environment", async () => {
  const provider = new BankActivityPlaidFake();
  const transactions = provider.initialTransactions();
  Object.assign(transactions[0], {
    amount: -25, authorized_date: "2026-09-17", payment_channel: "online",
    personal_finance_category: { primary: "INCOME", detailed: "INCOME_OTHER_INCOME", confidence_level: "HIGH" },
    counterparties: [{ name: "Fixture Bakery Supply", type: "merchant", confidence_level: "HIGH" }],
  });
  provider.initialTransactions = () => transactions;
  const { fixture } = await promotedFixture(provider);
  try {
    for (const kind of ["gmail", "drive", "calendar"]) {
      fixture.raw(`INSERT INTO sources(name,kind,status,created_at,stale_reason,expected_refresh_seconds)
        VALUES (?,?,'error','2026-10-05T12:00:00Z','AUTH_EXPIRED',86400)`, kind, kind);
    }
    const row = '| 2026-09-18 | Fixture Bakery Supply | USD 25.00 | in |';
    const q = `What amount does the bank activity record list for this one Sandbox row: ${row.replace('USD 25.00', '[amount to verify]')}? Quote this one row only, not a sum.`;
    const read = async () => (await ownerPost(fixture, '/api/rag/think', { q })).json();
    const answer = await read();
    assert.equal(answer.answer_contract.kind, 'ledger');
    assert.equal(answer.answer.split('\n')[0], `The requested row says: ${JSON.stringify(row)} [1].`);
    assert.equal(answer.citations.length, 1);
    assert.equal(answer.citations[0].source, 'bank_activity');
    assert.match(answer.answer, /Coverage:.*test data \(Plaid Sandbox\)/);
    assert.doesNotMatch(answer.answer, /USD 12\.50/);
    assert.doesNotMatch(answer.answer, /email|drive|calendar|reconnect|failed/i);
    assert.equal(answer.source_coverage_note, undefined);
    // The internal score stays with the key reader. The owner reads its gaps in words.
    assert.equal(Object.hasOwn(answer, 'confidence') || Object.hasOwn(answer, 'confidence_text'), false);
    const inside = await (await fixture.post('/api/rag/think', { q }, { 'X-Admin-Key': fixture.env.ADMIN_KEY })).json();
    assert.equal(inside.answer, answer.answer);
    assert.equal(inside.confidence.percent, 0, 'a row lookup does not assess coverage or completeness');
    assert.ok(inside.confidence.missing.length > 0);
    for (const gap of inside.confidence.missing) assert.ok(answer.answer.includes(gap), 'the owner reads: ' + gap);

    fixture.env.BANK_FEED_ENV = 'production';
    assert.deepEqual((await read()).citations, []);
    fixture.env.BANK_FEED_ENV = 'sandbox';
    const duplicate = fixture.first(`SELECT id, payee, direction FROM fin_transactions
      WHERE posted_on='2026-09-18' AND direction='outflow' LIMIT 1`);
    fixture.raw("UPDATE fin_transactions SET direction='inflow', payee='Fixture Bakery Supply' WHERE id=?", duplicate.id);
    assert.deepEqual((await read()).citations, [], 'two current postings cannot nominate one row');
    fixture.raw('UPDATE fin_transactions SET direction=?, payee=? WHERE id=?', duplicate.direction, duplicate.payee, duplicate.id);
    fixture.raw("UPDATE fin_transactions SET amount_minor=2600 WHERE posted_on='2026-09-18' AND direction='inflow'");
    const changed = await read();
    assert.deepEqual(changed.citations, []);
    assert.doesNotMatch(changed.answer, /USD 25\.00|USD 26\.00/);
  } finally {
    fixture.close();
  }
});

test("Setup asks about the selected bank record when another account has a matching posting", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-12T01:00:00Z") });
  const provider = new BankActivityPlaidFake();
  const transactions = provider.initialTransactions();
  Object.assign(transactions[0], {
    amount: -78.50,
    name: "Synthetic Unique Vendor",
    merchant_name: "Synthetic Unique Vendor",
  });
  Object.assign(transactions[1], { amount: 42.19 });
  Object.assign(transactions[3], { amount: 19.17 });
  provider.initialTransactions = () => transactions;
  const { fixture } = await promotedFixture(provider);
  try {
    const uniqueRow = "| 2026-09-18 | Synthetic Unique Vendor | USD 78.50 | in |";
    const targetRow = "| 2026-10-02 | Sample Utility Co | USD 42.19 | out |";
    const peerRow = "| 2026-10-02 | Sample Utility Co | USD 19.17 | out |";
    const sourceFor = (row) => fixture.first(
      `SELECT d.doc_uid AS id FROM documents d JOIN chunks c ON c.doc_uid=d.doc_uid
        WHERE d.source='bank_activity' AND instr(c.text, ?) > 0`, row,
    )?.id;
    const [uniqueId, targetId, peerId] = [uniqueRow, targetRow, peerRow].map(sourceFor);
    assert.ok(uniqueId && targetId && peerId && targetId !== peerId, "distinct saved account documents reached");
    const accountRef = targetId.split(":")[1];
    assert.match(accountRef, /^acct_[a-f0-9]{32}$/);

    const question = (qualifier = "") => "What amount does the bank activity record list for this one Sandbox row" +
      qualifier + ": " + targetRow.replace("USD 42.19", "[amount to verify]") + "? Quote this one row only, not a sum.";
    const ownerThink = async (q, expectSavedRead) => {
      const before = fixture.seen.sql.length;
      const response = await ownerPost(fixture, "/api/rag/think", { q });
      assert.equal(response.status, 200);
      const statements = fixture.seen.sql.slice(before);
      assert.ok(statements.some(sql => sql.includes("t.source_provider='plaid'")),
        "real owner session reached the current Plaid posting read");
      if (expectSavedRead !== undefined) {
        assert.equal(statements.some(sql => sql.includes("documents WHERE doc_uid = ?1 AND deleted_at IS NULL")),
          expectSavedRead, "distinguish ambiguity before fetch from a stale row after fetch");
      }
      const body = await response.json();
      assert.equal(body.answer_contract.kind, "ledger");
      assert.equal(Object.hasOwn(body, "confidence"), false);
      return body;
    };
    const expectUnverified = (body, id, expectedMinor = 4219) => {
      assert.deepEqual(body.citations, []);
      assert.throws(() => setupTestOwner.answerCheck(body, id, expectedMinor), { message: "answer-source" });
      assert.deepEqual(setupTestOwner.answerLeadEvidence("money", body, id, expectedMinor), {
        schema: 1, stage: "money", route: "ledger", leadLine: "[redacted]", figures: [], truncated: false,
      });
    };

    // A cross-account collision gives the field symptom even with both saved rows present.
    expectUnverified(await ownerThink(question(), false), targetId);

    const runJourney = async (ids) => {
      const evidence = [];
      const { api } = leadTransport.transport({ evidence });
      const fallback = api.fetch;
      const asked = [];
      const fetched = [];
      api.fetch = async (path, init) => {
        const body = init.body ? JSON.parse(init.body) : {};
        const args = body.params?.arguments;
        if (path === "/api/bank-feed/accounts") return Response.json({ accounts: [{ account_ref: accountRef }] });
        if (path === "/mcp" && args?.query === "bank activity Sandbox") {
          return Response.json({ id: body.id, result: { content: [{ type: "text",
            text: JSON.stringify({ results: ids.map(id => ({ id })) }) }] } });
        }
        if (path === "/mcp" && args?.id?.startsWith("bank_activity:")) {
          fetched.push(args.id);
          const result = await readOwnerDocumentPage(fixture.env, args, ORIGIN);
          return Response.json({ id: body.id, result });
        }
        if (path === "/api/rag/think" && body.q.includes("this one Sandbox row")) {
          assert.match(body.q, /\[amount to verify\]/, "Setup held out the known bank amount");
          const reply = await ownerThink(body.q);
          asked.push(reply);
          return Response.json(reply);
        }
        return fallback(path, init);
      };
      const receipt = await setupTestOwner.create(api, { keepGoing: true, firstAnswerMatched: true, bankSaved: true }).run();
      assert.equal(receipt.bank.status, "PASS");
      assert.equal(receipt.documentAnswer.status, "PASS");
      assert.deepEqual(fetched, [ids[0]], "Setup fetched the first ranked bank record");
      assert.equal(asked.length, 1, "Setup submitted the masked row to the owner endpoint");
      return { receipt, lead: evidence.find(value => value.stage === "money") };
    };

    const passing = await runJourney([uniqueId, targetId]);
    assert.equal(passing.receipt.moneyAnswer.status, "PASS",
      JSON.stringify({ moneyAnswer: passing.receipt.moneyAnswer, lead: passing.lead }));
    assert.deepEqual(passing.lead.figures, [{ section: "lead", minor: 7850, origin: "target" }]);

    // A unique posting whose amount changed after indexing has the same receipt.
    const uniqueQuestion = "What amount does the bank activity record list for this one Sandbox row: " +
      uniqueRow.replace("USD 78.50", "[amount to verify]") + "? Quote this one row only, not a sum.";
    const changed = fixture.raw("UPDATE fin_transactions SET amount_minor=7851 WHERE posted_on='2026-09-18' AND amount_minor=7850");
    assert.equal(changed.changes, 1);
    expectUnverified(await ownerThink(uniqueQuestion, true), uniqueId, 7850);
    fixture.raw("UPDATE fin_transactions SET amount_minor=7850 WHERE posted_on='2026-09-18' AND amount_minor=7851");
    t.diagnostic("Unscoped cross-account ambiguity and stale saved text produce the same ledger refusal.");

    const collision = await runJourney([targetId, uniqueId]);
    assert.equal(collision.receipt.moneyAnswer.status, "PASS",
      JSON.stringify({ moneyAnswer: collision.receipt.moneyAnswer, lead: collision.lead }));
    assert.deepEqual(collision.lead.figures, [{ section: "lead", minor: 4219, origin: "target" }]);

    // Binding the account preserves the exact saved-text and uniqueness checks.
    const scoped = question(" for account " + accountRef);
    const posting = fixture.first("SELECT id FROM fin_transactions WHERE posted_on='2026-10-02' AND amount_minor=4219");
    assert.ok(posting);
    fixture.raw("UPDATE fin_transactions SET amount_minor=4220 WHERE id=?", posting.id);
    expectUnverified(await ownerThink(scoped, true), targetId);
    fixture.raw("UPDATE fin_transactions SET amount_minor=4219 WHERE id=?", posting.id);
    const duplicate = fixture.raw(
      `UPDATE fin_transactions SET posted_on='2026-10-02', direction='outflow', payee='Sample Utility Co'
        WHERE posted_on='2026-09-18' AND amount_minor=7850`,
    );
    assert.equal(duplicate.changes, 1);
    expectUnverified(await ownerThink(scoped, false), targetId);
  } finally {
    fixture.close();
  }
});

test("account-bound exact row survives a cross-account collision without exposing assessment", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-12T01:00:00Z") });
  const provider = new BankActivityPlaidFake();
  const transactions = provider.initialTransactions();
  Object.assign(transactions[1], { amount: 42.19 });
  Object.assign(transactions[3], { amount: 19.17 });
  provider.initialTransactions = () => transactions;
  const { fixture } = await promotedFixture(provider);
  try {
    const record = savedBankDoc(fixture, "2026-10");
    const targetRow = "| 2026-10-02 | Sample Utility Co | USD 42.19 | out |";
    assert.ok(record.text.includes(targetRow), "selected saved account contains the exact oracle row");
    const read = async q => {
      const before = fixture.seen.sql.length;
      const response = await ownerPost(fixture, "/api/rag/think", { q });
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.ok(fixture.seen.sql.slice(before).some(sql => sql.includes("t.source_provider='plaid'")),
        "real owner route reached current postings, including for a negative result");
      assert.equal(Object.hasOwn(body, "confidence"), false);
      assert.equal(body.answer_contract.kind, "ledger");
      return body;
    };
    const question = bankRowQuestion(targetRow, record.accountRef);
    const unqualified = await read(question.replace(" for account " + record.accountRef, ""));
    assert.deepEqual(unqualified.citations, []);
    assert.deepEqual(setupTestOwner.answerFigureReceipt(unqualified.answer).figures, []);
    t.diagnostic("Unqualified collision reached postings and produced no figure or citation.");
    const answer = await read(question);
    assert.match(answer.answer, /USD 42\.19/);
    assert.doesNotMatch(answer.answer, /USD 19\.17|confidence|\b(?:High|Medium|Low)\b/);
    assert.deepEqual(answer.citations.map(c => c.source + ":" + c.ref), [record.id]);
    assert.deepEqual(setupTestOwner.answerFigureReceipt(answer.answer).figures,
      [{ section: "lead", minor: 4219 }]);
    for (const label of ["Coverage:", "Missing or counted twice:", "Estimates:", "How to check:"])
      assert.ok(answer.answer.includes(label), "owner answer retains " + label);
  } finally {
    fixture.close();
  }
});

test("exact bank row diagnostics preserve account, saved-text and same-account uniqueness guards", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-12T01:00:00Z") });
  const { fixture } = await promotedFixture();
  try {
    const record = savedBankDoc(fixture, "2026-10");
    const row = "| 2026-10-02 | Sample Utility Co | USD 8.25 | out |";
    const q = bankRowQuestion(row, record.accountRef);
    const read = async (question, branch, count, postingRead = true) => {
      const before = fixture.seen.sql.length;
      const headers = { ...await fixture.ownerHeaders(), "X-Brain-Test-Bank-Row": "1" };
      const response = await fixture.post("/api/rag/think", { q: question }, headers);
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.deepEqual(body.bank_row_probe, { matchingPostingCount: count, workerBranch: branch });
      assert.equal(fixture.seen.sql.slice(before).some(sql => sql.includes("t.source_provider='plaid'")), postingRead,
        "branch diagnostic and SQL log establish the reached decision");
      assert.equal(Object.hasOwn(body, "confidence"), false);
      if (branch !== "exact-row-verified") {
        assert.deepEqual(body.citations, []);
        assert.deepEqual(setupTestOwner.answerFigureReceipt(body.answer).figures, []);
      }
      return body;
    };
    const verified = await read(q, "exact-row-verified", 1);
    assert.deepEqual(verified.citations.map(c => c.source + ":" + c.ref), [record.id]);
    assert.match(verified.answer, /USD 8\.25/);
    const ordinary = await ownerPost(fixture, "/api/rag/think", { q });
    assert.equal((await ordinary.json()).bank_row_probe, undefined, "ordinary owner answer has no TEST diagnostic");
    const unqualified = await ownerPost(fixture, "/api/rag/think", {
      q: q.replace(" for account " + record.accountRef, ""),
    });
    assert.equal((await unqualified.json()).bank_row_probe, undefined);
    const target = fixture.first("SELECT id,account_slug FROM fin_transactions WHERE posted_on='2026-10-02' AND account_slug=(SELECT account_slug FROM fin_accounts WHERE mask='0042')");
    assert.ok(target);
    assert.equal(fixture.raw("UPDATE fin_transactions SET amount_minor=826 WHERE id=?", target.id).changes, 1);
    await read(q, "exact-row-saved-row-mismatch", 1);
    assert.equal(fixture.raw("UPDATE fin_transactions SET amount_minor=825 WHERE id=?", target.id).changes, 1);
    assert.equal(fixture.raw("UPDATE fin_transactions SET posted_on='2026-10-02',direction='outflow',payee='Sample Utility Co' WHERE account_slug=? AND posted_on='2026-09-18'", target.account_slug).changes, 1);
    await read(q, "exact-row-ambiguous", 2);
    await read(q.replace(record.accountRef, "acct_" + "0".repeat(32)), "exact-row-account-unavailable", null, false);
    fixture.env.BRAIN_TIMEZONE = "America/Phoenix";
    t.mock.timers.setTime(Date.parse("2026-10-05T01:00:00Z"));
    await read(q.replace("2026-10-02", "2026-10-05"), "exact-row-future-date", null, false);
  } finally {
    fixture.close();
  }
});

test("Setup binds its masked collision row and writes the verified bankRow sidecar", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-12T01:00:00Z") });
  const provider = new BankActivityPlaidFake();
  const transactions = provider.initialTransactions();
  Object.assign(transactions[1], { amount: 42.19 });
  Object.assign(transactions[3], { amount: 19.17 });
  provider.initialTransactions = () => transactions;
  const { fixture } = await promotedFixture(provider);
  try {
    const record = savedBankDoc(fixture, "2026-10");
    for (const keepGoing of [true, false]) {
      const result = await runBankRowSelection(fixture, [record], { keepGoing });
      assert.deepEqual(result.fetched, [record.id]);
      assert.equal(result.asked.length, 1, "Setup submitted one masked owner question");
      assert.ok(result.asked[0].postingRead);
      assert.ok(result.asked[0].q.includes(" for account " + record.accountRef + ":"));
      assert.ok(result.asked[0].q.includes("[amount to verify]"));
      assert.doesNotMatch(result.asked[0].q, /42\.19|19\.17/);
      assert.deepEqual(result.lead.bankRow, {
        documentIdHash: createHash("sha256").update(record.id).digest("hex"),
        rowDate: "2026-10-02", accountRef: record.accountRef,
        matchingPostingCount: 1, workerBranch: "exact-row-verified",
      });
      assert.deepEqual(result.lead.figures, [{ section: "lead", minor: 4219, origin: "target" }]);
      assert.doesNotMatch(JSON.stringify(result.lead.bankRow), /Sample Utility|bank_activity:|USD/);
    }
  } finally {
    fixture.close();
  }
});

function savedBankDoc(fixture, month) {
  const record = fixture.first(
    `SELECT d.doc_uid AS id, c.text FROM documents d JOIN chunks c ON c.doc_uid=d.doc_uid AND c.chunk_ix=0
      WHERE d.source='bank_activity' AND d.source_id LIKE ? AND d.title LIKE '%Everyday checking%'`,
    `%:${month}`,
  );
  assert.ok(record);
  return { ...record, accountRef: record.id.split(":")[1] };
}

function bankRowQuestion(row, accountRef) {
  return "What amount does the bank activity record list for this one Sandbox row for account " + accountRef +
    ": " + row.replace(/USD [\d,.]+/, "[amount to verify]") + "? Quote this one row only, not a sum.";
}

async function runBankRowSelection(fixture, records, { accountRef = records[0].accountRef, keepGoing = true } = {}) {
  const evidence = [], fetched = [], asked = [];
  const { api } = leadTransport.transport({ evidence });
  const fallback = api.fetch;
  api.fetch = async (path, init) => {
    const body = init.body ? JSON.parse(init.body) : {};
    const args = body.params?.arguments;
    if (path === "/api/bank-feed/accounts") return Response.json({ accounts: [{ account_ref: accountRef }] });
    if (path === "/api/bank-feed/status") {
      const local = await fallback(path, init);
      const value = await local.json();
      if (value.connections.length) {
        const workerStatus = await fixture.worker.fetch(new Request(ORIGIN + path, { headers: await fixture.ownerHeaders() }),
          fixture.env, { waitUntil() {}, passThroughOnException() {} });
        assert.equal(workerStatus.status, 200);
        value.latest_bank_activity_day = (await workerStatus.json()).latest_bank_activity_day;
      }
      return Response.json(value);
    }
    if (path === "/mcp" && args?.query?.startsWith("bank activity")) {
      const results = args.query === "bank activity Sandbox" ? records.map(({ id }) => ({ id })) : [];
      return Response.json({ id: body.id, result: { content: [{ type: "text", text: JSON.stringify({ results }) }] } });
    }
    if (path === "/mcp" && args?.id?.startsWith("bank_activity:")) {
      fetched.push(args.id);
      return Response.json({ id: body.id, result: await readOwnerDocumentPage(fixture.env, args, ORIGIN) });
    }
    if (path === "/api/rag/think" && body.q.includes("this one Sandbox row")) {
      const before = fixture.seen.sql.length;
      const headers = await fixture.ownerHeaders();
      const probe = init.headers["X-Brain-Test-Bank-Row"];
      if (probe) headers["X-Brain-Test-Bank-Row"] = probe;
      const response = await fixture.post(path, body, headers);
      const postingRead = fixture.seen.sql.slice(before).some(sql => sql.includes("t.source_provider='plaid'"));
      asked.push({ q: body.q, postingRead });
      return response;
    }
    return fallback(path, init);
  };
  const receipt = await setupTestOwner.create(api, { keepGoing, firstAnswerMatched: true, bankSaved: true }).run();
  assert.equal(receipt.bank.status, "PASS", JSON.stringify(receipt.bank));
  assert.equal(receipt.documentAnswer.status, "PASS");
  return { receipt, fetched, asked, lead: evidence.find(value => value.stage === "money") };
}

test("Setup names an unbound selected bank row before asking Think", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-12T01:00:00Z") });
  const { fixture } = await promotedFixture();
  try {
    const record = savedBankDoc(fixture, "2026-10");
    const otherRef = fixture.first("SELECT account_ref FROM plaid_account_entity_assignments WHERE account_ref<>?", record.accountRef).account_ref;
    for (const keepGoing of [true, false]) {
      const result = await runBankRowSelection(fixture, [record], { accountRef: otherRef, keepGoing });
      assert.deepEqual(result.fetched, [record.id], "Setup reached the picked saved document");
      assert.deepEqual(result.receipt.moneyAnswer, { status: "FAIL", reason: "bank-account-unbound" });
      assert.deepEqual(result.asked, [], "Setup issued no unqualified question after the account check");
      assert.deepEqual(result.lead.bankRow, {
        documentIdHash: createHash("sha256").update(record.id).digest("hex"),
        rowDate: "2026-10-02", accountRef: null, matchingPostingCount: null, workerBranch: "not-requested",
      });
    }
  } finally {
    fixture.close();
  }
});

test("uppercase public account references reach the exact posting read", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-12T01:00:00Z") });
  const { fixture } = await promotedFixture();
  try {
    const record = savedBankDoc(fixture, "2026-10");
    const before = fixture.seen.sql.length;
    const q = bankRowQuestion("| 2026-10-02 | Sample Utility Co | USD 8.25 | out |", record.accountRef.toUpperCase());
    const response = await ownerPost(fixture, "/api/rag/think", { q });
    assert.equal(response.status, 200);
    assert.ok(fixture.seen.sql.slice(before).some(sql => sql.includes("t.source_provider='plaid'")), "exact Plaid posting read reached");
    const body = await response.json();
    assert.equal(body.citations[0]?.ref, record.id.slice("bank_activity:".length));
    assert.match(body.answer, /USD 8\.25/);
  } finally {
    fixture.close();
  }
});

test("Setup skips a ranked document containing only owned-transfer rows", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-12T01:00:00Z") });
  const { fixture } = await promotedFixture();
  try {
    const legs = fixture.raw(
      `UPDATE fin_transactions SET amount_minor=30000,description='TRANSFER FROM X1177 TO X0042',payee=NULL
         WHERE posted_on='2026-09-18' AND account_slug IN (SELECT account_slug FROM fin_accounts WHERE mask IN ('0042','1177'))`,
    );
    assert.equal(legs.changes, 2);
    const write = await writeBankActivityDocuments(fixture.env, { metadataChanges: 1, at: "2026-10-05T12:30:00Z" });
    assert.equal(write.failed, 0);
    const transfer = savedBankDoc(fixture, "2026-09"), settled = savedBankDoc(fixture, "2026-10");
    assert.match(transfer.text, /Moved between your own accounts:[\s\S]*\| 2026-09-18 \| USD 300\.00 \|/);
    const result = await runBankRowSelection(fixture, [transfer, settled]);
    assert.equal(result.fetched[0], transfer.id, "the ranked transfer document reached the row picker");
    assert.deepEqual(result.fetched, [transfer.id, settled.id]);
    assert.equal(result.asked.length, 1);
    assert.ok(result.asked[0].postingRead);
    assert.equal(result.receipt.moneyAnswer.status, "PASS", result.receipt.moneyAnswer.reason);
  } finally {
    fixture.close();
  }
});

test("Setup uses the Worker owner-day cutoff before picking the newest bank row", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-12T01:00:00Z") });
  const provider = new BankActivityPlaidFake();
  const transactions = provider.initialTransactions();
  transactions.push({ ...transactions[1], transaction_id: "owner-day-tomorrow", date: "2026-10-05",
    name: "Synthetic Tomorrow", merchant_name: "Synthetic Tomorrow" });
  provider.initialTransactions = () => transactions;
  const { fixture } = await promotedFixture(provider);
  try {
    t.mock.timers.setTime(Date.parse("2026-10-05T01:00:00Z"));
    fixture.env.BRAIN_TIMEZONE = "America/Phoenix";
    const record = savedBankDoc(fixture, "2026-10");
    assert.match(record.text, /\| 2026-10-05 \| Synthetic Tomorrow [^\n]*\n\| 2026-10-02 \|/);
    const q = bankRowQuestion("| 2026-10-05 | Synthetic Tomorrow | USD 8.25 | out |", record.accountRef);
    const before = fixture.seen.sql.length;
    const response = await ownerPost(fixture, "/api/rag/think", { q });
    assert.deepEqual((await response.json()).citations, []);
    assert.equal(fixture.seen.sql.slice(before).some(sql => sql.includes("t.source_provider='plaid'")), false,
      "owner-zone date guard refused the future row before the posting read");
    const result = await runBankRowSelection(fixture, [record]);
    assert.deepEqual(result.fetched, [record.id], "Setup reached the document with a tomorrow row");
    assert.equal(result.asked.length, 1);
    assert.match(result.asked[0].q, /\| 2026-10-02 \|/);
    assert.ok(result.asked[0].postingRead);
    assert.equal(result.receipt.moneyAnswer.status, "PASS", result.receipt.moneyAnswer.reason);
  } finally {
    fixture.close();
  }
});

test("Setup evidence identifies the exact bank row branch on a stale saved posting", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-12T01:00:00Z") });
  const { fixture } = await promotedFixture();
  try {
    const record = savedBankDoc(fixture, "2026-10");
    const assertProbe = async (workerBranch, matchingPostingCount) => {
      const result = await runBankRowSelection(fixture, [record]);
      assert.deepEqual(result.fetched, [record.id]);
      assert.equal(result.asked.length, 1);
      assert.ok(result.asked[0].postingRead);
      if (workerBranch === "exact-row-verified") {
        assert.equal(result.receipt.moneyAnswer.status, "PASS");
      } else {
        assert.deepEqual(result.receipt.moneyAnswer, { status: "FAIL", reason: "answer-source" });
      }
      assert.deepEqual(result.lead.bankRow, {
        documentIdHash: createHash("sha256").update(record.id).digest("hex"),
        rowDate: "2026-10-02", accountRef: record.accountRef, matchingPostingCount, workerBranch,
      });
      assert.doesNotMatch(JSON.stringify(result.lead.bankRow), /Sample Utility|bank_activity:|USD/);
      if (workerBranch !== "exact-row-verified") assert.doesNotMatch(JSON.stringify(result.lead), /USD 8\.2[56]/);
    };
    const q = bankRowQuestion("| 2026-10-02 | Sample Utility Co | USD 8.25 | out |", record.accountRef);
    const ordinary = await ownerPost(fixture, "/api/rag/think", { q });
    assert.equal(ordinary.status, 200);
    const body = await ordinary.json();
    assert.equal(body.citations[0]?.ref, record.id.slice("bank_activity:".length));
    assert.equal(body.bank_row_probe, undefined, "the ordinary owner request did not ask for TEST evidence");
    await assertProbe("exact-row-verified", 1);
    const target = fixture.first(
      "SELECT id,account_slug FROM fin_transactions WHERE posted_on='2026-10-02' AND account_slug=(SELECT account_slug FROM fin_accounts WHERE mask='0042')",
    );
    assert.equal(fixture.raw("UPDATE fin_transactions SET amount_minor=826 WHERE id=?", target.id).changes, 1);
    await assertProbe("exact-row-saved-row-mismatch", 1);
    assert.equal(fixture.raw("UPDATE fin_transactions SET payee='Synthetic Replacement' WHERE id=?", target.id).changes, 1);
    await assertProbe("exact-row-no-match", 0);
    assert.equal(fixture.raw("UPDATE fin_transactions SET payee='Sample Utility Co' WHERE id=?", target.id).changes, 1);
    const duplicate = fixture.raw(
      "UPDATE fin_transactions SET posted_on='2026-10-02',direction='outflow',payee='Sample Utility Co' WHERE account_slug=? AND posted_on='2026-09-18'",
      target.account_slug,
    );
    assert.equal(duplicate.changes, 1);
    await assertProbe("exact-row-ambiguous", 2);
  } finally {
    fixture.close();
  }
});

test("A-R6 scheduled writer separates bilateral legs and fails closed when cross-account analysis fails", async () => {
  const { fixture } = await promotedFixture();
  try {
    const checking = fixture.first("SELECT account_slug FROM fin_accounts WHERE mask='0042' AND superseded_by_id IS NULL");
    const card = fixture.first("SELECT account_slug FROM fin_accounts WHERE mask='1177' AND superseded_by_id IS NULL");
    assert.ok(checking?.account_slug && card?.account_slug, "owned endpoint accounts were selected");
    fixture.raw(
      "UPDATE fin_transactions SET amount_minor=30000,direction='inflow',description='TRANSFER FROM X1177 TO X0042',payee=NULL WHERE account_slug=? AND posted_on='2026-09-18'",
      checking.account_slug,
    );
    fixture.raw(
      "UPDATE fin_transactions SET amount_minor=30000,direction='outflow',description='TRANSFER FROM X1177 TO X0042',payee=NULL WHERE account_slug=? AND posted_on='2026-09-18'",
      card.account_slug,
    );
    const receipt = await writeBankActivityDocuments(fixture.env, {
      metadataChanges: 1,
      at: "2026-10-05T12:30:00.000Z",
    });
    assert.ok(receipt.transfer_decision_count > 0, "writer reached cross-account transfer analysis");
    assert.equal(receipt.failed, 0);

    const documentText = label => fixture.first(
        `SELECT c.text FROM documents d JOIN chunks c ON c.doc_uid=d.doc_uid AND c.chunk_ix=0
          WHERE d.source='bank_activity' AND d.source_id LIKE '%:2026-09'
            AND d.title LIKE ? LIMIT 1`,
        `%${label}%`,
      ).text;
    for (const label of ["Everyday checking", "Everyday card"]) {
      const text = documentText(label);
      assert.match(text, /Settled transaction count: 1/);
      assert.match(text, /Money in: USD 0\.00[\s\S]*Money out: USD 0\.00/);
      assert.match(text, /Moved between your own accounts/);
      assert.match(text, /USD 300\.00/);
    }

    // Row eligibility remains limited to confirmed USD accounts, but endpoint
    // uniqueness must be resolved against every owned account. A non-USD
    // duplicate is ineligible for pairing and still keeps this mask ambiguous.
    fixture.raw(
      `INSERT INTO fin_accounts
        (account_slug,entity_slug,institution,label,account_kind,balance_role,mask,currency,
         feed_mode,provenance,basis_state,recorded_at)
       VALUES ('duplicate-mask-eur',?,'Fixture Bank','Ineligible duplicate','other','neither',
         '0042','EUR','none','owner_stated','confirmed','2026-10-05T12:30:30.000Z')`,
      SECONDARY_ENTITY,
    );
    const ambiguous = await writeBankActivityDocuments(fixture.env, {
      metadataChanges: 1,
      at: "2026-10-05T12:30:31.000Z",
    });
    assert.ok(ambiguous.transfer_decision_count > 0, "duplicate-mask arm reached transfer analysis");
    assert.equal(ambiguous.failed, 0);
    const counted = [
      ["Everyday checking", /Money in: USD 300\.00[\s\S]*Money out: USD 0\.00/],
      ["Everyday card", /Money in: USD 0\.00[\s\S]*Money out: USD 300\.00/],
    ];
    for (const [label, totals] of counted) {
      const text = documentText(label);
      assert.match(text, totals, `${label} affected leg stayed in the lead figures`);
      assert.match(text, /possible move between your own accounts, kept in Money in and Money out/);
      assert.doesNotMatch(text, /Moved between your own accounts:/);
    }

    const storedBefore = fixture.first("SELECT COUNT(*) AS n FROM documents WHERE source='bank_activity'").n;
    fixture.control.failOn = /SELECT a\.id,a\.account_slug,a\.entity_slug/;
    const failed = await writeBankActivityDocuments(fixture.env, {
      metadataChanges: 1,
      at: "2026-10-05T12:31:00.000Z",
    });
    assert.ok(failed.failed > 0, "analysis failure reached the document failure receipt");
    assert.equal(failed.ingest_calls, 0, "no document is certified without cross-account analysis");
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM documents WHERE source='bank_activity'").n, storedBefore);
  } finally {
    fixture.close();
  }
});

function addHistoricalMonths(fixture) {
  const accounts = fixture.rows(
    "SELECT account_slug,source_feed FROM fin_accounts WHERE feed_mode='live' ORDER BY account_slug",
  );
  for (const [accountIndex, account] of accounts.entries()) {
    for (const [monthIndex, month] of ["2026-07", "2026-06", "2026-05"].entries()) {
      fixture.raw(
        `INSERT INTO fin_transactions
           (tenant_id,txn_uid,account_slug,posted_on,amount_minor,direction,currency,pending,
            provenance,source_locator,source_feed,basis_state,recorded_at,source_provider)
         VALUES ('primary',?,?,?,?,?,'USD',0,'feed',?,?, 'confirmed',?,'plaid')`,
        `historical-${accountIndex}-${monthIndex}`,
        account.account_slug,
        `${month}-15`,
        1000 + accountIndex + monthIndex,
        monthIndex % 2 ? "inflow" : "outflow",
        "plaid/transactions/historical-fixture",
        account.source_feed,
        "2026-10-05T17:00:00.000Z",
      );
    }
  }
}

test("cron promotion writes dated searchable account-month documents and both negative controls reach their gates", async () => {
  const fixture = await newFixture();
  const provider = new BankActivityPlaidFake();
  const previousFetch = globalThis.fetch;
  try {
    const blocked = await prepareBlocked(fixture, provider);
    assert.equal(blocked.bank_activity.decision, "promotion_gate_checked");
    assert.equal(blocked.bank_activity.outcome, "no_committed_promotion");
    assert.equal(blocked.bank_activity.ingest_calls, 0);
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM documents WHERE source='bank_activity'").n, 0);

    const providerValue = fixture.env.BANK_FEED_PROVIDER;
    delete fixture.env.BANK_FEED_PROVIDER;
    const notPlaid = await writeBankActivityDocuments(fixture.env, { committedPromotions: 1 });
    fixture.env.BANK_FEED_PROVIDER = providerValue;
    assert.equal(notPlaid.decision, "promotion_gate_checked");
    assert.equal(notPlaid.outcome, "not_plaid");
    assert.equal(notPlaid.ingest_calls, 0);

    assignDirectly(fixture);
    globalThis.fetch = provider.fetch.bind(provider);
    await runScheduled(fixture);
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM documents WHERE source='bank_activity'").n, 6);

    const september = await search(fixture, {
      q: "bank activity September 2026",
      source: "bank_activity",
      from: "2026-09-01",
      to: "2026-09-30",
    });
    assert.equal(september.results.length, 3, JSON.stringify(september));
    assert.ok(september.results.every((row) => row.source_id.endsWith(":2026-09")));
    assert.ok(september.results.every((row) => !row.source_id.endsWith(":2026-10")));

    const stored = fixture.rows(
      "SELECT source_id,title,document_date,date_source,date_reliable,entity_slug,meta FROM documents WHERE source='bank_activity'",
    );
    for (const row of stored) {
      assert.match(row.source_id, /^acct_[a-f0-9]{32}:2026-(09|10)$/);
      assert.equal(row.date_reliable, 1);
      assert.ok(["bank_feed:latest_posted_on", "bank_feed:month_end_no_settled_rows"].includes(row.date_source));
      const lineage = JSON.parse(row.meta).evidence_lineage;
      assert.equal(lineage.kind, "derived_record");
      assert.equal(lineage.root_ids.length, 1);
    }
  } finally {
    globalThis.fetch = previousFetch;
    fixture.close();
  }
});

test("the final owner assignment waitUntil path writes the same documents", async () => {
  const fixture = await newFixture();
  const provider = new BankActivityPlaidFake();
  const previousFetch = globalThis.fetch;
  globalThis.fetch = provider.fetch.bind(provider);
  try {
    await prepareBlocked(fixture, provider);
    const assignments = fixture.rows(
      "SELECT account_ref,provider_account_id FROM plaid_account_entity_assignments ORDER BY provider_account_id",
    );
    for (const assignment of assignments) {
      const response = await ownerPost(fixture, "/api/bank-feed/accounts/assign", {
        request_id: `assignment-${assignment.account_ref}`,
        account_ref: assignment.account_ref,
        entity_slug: assignment.provider_account_id.includes("retirement") ? SECONDARY_ENTITY : PRIMARY_ENTITY,
      });
      assert.equal(response.status, 201, await response.text());
    }
    assert.equal(fixture.waitUntil.length, 1);
    await Promise.all(fixture.waitUntil);
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM documents WHERE source='bank_activity'").n, 6);
  } finally {
    globalThis.fetch = previousFetch;
    fixture.close();
  }
});

test("an assignment refresh falls back to the writer when provider sync has no promotion", async () => {
  const calls = [];
  const writer = async (_env, options) => {
    calls.push({ kind: "writer", options });
    return { ran: true, outcome: "ran", complete_sweep: false };
  };
  const control = await refreshBankActivityAfterAccountAssignment({}, {
    runFeedSliceImpl: async () => {
      calls.push({ kind: "sync-control" });
      return { ran: 1, bank_activity: { ran: true, outcome: "ran" } };
    },
    writeBankActivityDocumentsImpl: writer,
    now: "2026-10-05T12:10:00.000Z",
  });
  assert.equal(control.bank_activity.ran, true);
  assert.deepEqual(calls.map((call) => call.kind), ["sync-control"],
    "the promotion control must not invoke a duplicate writer pass");

  const fallback = await refreshBankActivityAfterAccountAssignment({}, {
    runFeedSliceImpl: async () => {
      calls.push({ kind: "sync-no-promotion" });
      return { ran: 0, bank_activity: { ran: false, outcome: "no_committed_promotion" } };
    },
    writeBankActivityDocumentsImpl: writer,
    now: "2026-10-05T12:11:00.000Z",
  });
  assert.equal(fallback.bank_activity.ran, true);
  assert.deepEqual(calls.map((call) => call.kind), ["sync-control", "sync-no-promotion", "writer"],
    "the no-promotion mutation must reach the metadata writer decision point");
  assert.deepEqual(calls.at(-1).options, {
    metadataChanges: 1,
    at: "2026-10-05T12:11:00.000Z",
  });
});

test("unchanged and one-row promotions are deterministic, while a removal rewrites zero activity", async () => {
  const { fixture, provider } = await promotedFixture();
  try {
    const queuedBefore = fixture.first("SELECT COUNT(*) AS n FROM vector_outbox").n;
    provider.queue("empty");
    fixture.raw("UPDATE plaid_reconciliation SET due_at='2000-01-01T00:00:00.000Z'");
    const unchanged = await runPlaidFeedSlice(fixture.env, {
      fetchImpl: provider.fetch.bind(provider),
      now: "2026-10-05T13:00:00.000Z",
    });
    assert.equal(unchanged.bank_activity.ingest_calls, 6);
    assert.equal(unchanged.bank_activity.unchanged, 6);
    assert.equal(unchanged.bank_activity.updated, 0);
    assert.equal(fixture.first("SELECT COUNT(*) AS n FROM vector_outbox").n, queuedBefore);

    provider.queue("new");
    fixture.raw("UPDATE plaid_reconciliation SET due_at='2000-01-01T00:00:00.000Z'");
    const changed = await runPlaidFeedSlice(fixture.env, {
      fetchImpl: provider.fetch.bind(provider),
      now: "2026-10-05T14:00:00.000Z",
    });
    assert.equal(changed.bank_activity.updated, 1);
    assert.equal(changed.bank_activity.unchanged, 5);

    provider.queue("remove");
    fixture.raw("UPDATE plaid_reconciliation SET due_at='2000-01-01T00:00:00.000Z'");
    const removed = await runPlaidFeedSlice(fixture.env, {
      fetchImpl: provider.fetch.bind(provider),
      now: "2026-10-05T15:00:00.000Z",
    });
    assert.equal(removed.bank_activity.updated, 1);
    const septemberChecking = fixture.first(
      `SELECT c.text FROM documents d JOIN chunks c ON c.doc_uid=d.doc_uid AND c.chunk_ix=0
        WHERE d.source='bank_activity' AND d.source_id LIKE '%:2026-09'
          AND d.entity_slug=? AND d.title LIKE '%Everyday checking%' LIMIT 1`,
      PRIMARY_ENTITY,
    );
    assert.match(septemberChecking.text, /This month includes 0 settled transactions/);
  } finally {
    fixture.close();
  }
});

test("writer storage failure cannot alter the committed sync result or cursor", async () => {
  const control = await promotedFixture();
  const failing = await promotedFixture();
  try {
    control.provider.queue("new");
    failing.provider.queue("new");
    control.fixture.raw("UPDATE plaid_reconciliation SET due_at='2000-01-01T00:00:00.000Z'");
    failing.fixture.raw("UPDATE plaid_reconciliation SET due_at='2000-01-01T00:00:00.000Z'");
    failing.fixture.control.failOn = /^\s*INSERT INTO documents\b/;
    const [good, bad] = await Promise.all([
      runPlaidFeedSlice(control.fixture.env, {
        fetchImpl: control.provider.fetch.bind(control.provider),
        now: "2026-10-05T16:00:00.000Z",
      }),
      runPlaidFeedSlice(failing.fixture.env, {
        fetchImpl: failing.provider.fetch.bind(failing.provider),
        now: "2026-10-05T16:00:00.000Z",
      }),
    ]);
    assert.equal(good.items[0].status, "complete");
    assert.equal(bad.items[0].status, good.items[0].status);
    assert.equal(bad.items[0].ok, good.items[0].ok);
    assert.equal(bad.items[0].code, good.items[0].code);
    assert.equal(bad.bank_activity.failed > 0, true);
    assert.equal(
      failing.fixture.first("SELECT cursor FROM bank_feed_items WHERE item_ref='item-bank-activity'").cursor,
      control.fixture.first("SELECT cursor FROM bank_feed_items WHERE item_ref='item-bank-activity'").cursor,
    );
    assert.equal(
      failing.fixture.first("SELECT status FROM bank_feed_items WHERE item_ref='item-bank-activity'").status,
      control.fixture.first("SELECT status FROM bank_feed_items WHERE item_ref='item-bank-activity'").status,
    );
  } finally {
    control.fixture.close();
    failing.fixture.close();
  }
});

test("paused mode and a settled no-promotion pass write nothing and prove their decisions", async () => {
  const { fixture } = await promotedFixture();
  try {
    fixture.seen.sql.length = 0;
    fixture.seen.binds.length = 0;
    const noPromotion = await writeBankActivityDocuments(fixture.env, { committedPromotions: 0 });
    assert.equal(noPromotion.decision, "promotion_gate_checked");
    assert.equal(noPromotion.outcome, "no_committed_promotion");
    assert.equal(noPromotion.ingest_calls, 0);
    assert.ok(fixture.seen.sql.length <= 3);
    assert.equal(fixture.seen.sql.some((sql) => /(?:INSERT|UPDATE)\s+(?:documents|chunks|vector_outbox)/i.test(sql)), false);

    fixture.env.VECTOR_DRAIN_MODE = "paused-for-upgrade";
    const paused = await writeBankActivityDocuments(fixture.env, { committedPromotions: 1 });
    assert.equal(paused.decision, "promotion_gate_checked");
    assert.equal(paused.outcome, "paused");
    assert.equal(paused.ingest_calls, 0);
  } finally {
    fixture.close();
  }
});

test("mutable rendered metadata restarts a bounded sweep before completion", async () => {
  const control = await promotedFixture();
  const mutated = await promotedFixture();
  try {
    addHistoricalMonths(control.fixture);
    addHistoricalMonths(mutated.fixture);

    const [controlPartial, mutatedPartial] = await Promise.all([
      writeBankActivityDocuments(control.fixture.env, {
        committedPromotions: 1,
        at: "2026-10-05T17:01:00.000Z",
      }),
      writeBankActivityDocuments(mutated.fixture.env, {
        committedPromotions: 1,
        at: "2026-10-05T17:01:00.000Z",
      }),
    ]);
    assert.equal(controlPartial.ran, true, "the unchanged control reached the writer decision point");
    assert.equal(mutatedPartial.ran, true, "the metadata mutation arm reached the writer decision point");
    assert.equal(controlPartial.complete_sweep, false);
    assert.equal(mutatedPartial.complete_sweep, false);
    assert.equal(controlPartial.ingest_calls, BANK_ACTIVITY_DOCUMENT_CAP);
    assert.equal(mutatedPartial.ingest_calls, BANK_ACTIVITY_DOCUMENT_CAP);

    const markerBefore = JSON.parse(mutated.fixture.first(
      "SELECT sync_cursor FROM sources WHERE name='bank_activity'",
    ).sync_cursor).ledger_marker;
    mutated.fixture.raw(
      `UPDATE fin_accounts SET label='Revised fixture account',mask='2468',currency='EUR'
        WHERE external_ref='account-checking-fixture' AND superseded_by_id IS NULL`,
    );
    mutated.fixture.raw(
      `UPDATE fin_entities SET display_label='Revised fixture entity'
        WHERE entity_slug=? AND superseded_by_id IS NULL`,
      PRIMARY_ENTITY,
    );
    mutated.fixture.raw(
      `UPDATE bank_feed_items SET institution_label='Revised fixture institution'
        WHERE item_ref='item-bank-activity'`,
    );

    const [controlComplete, restarted] = await Promise.all([
      writeBankActivityDocuments(control.fixture.env, {
        committedPromotions: 1,
        at: "2026-10-05T17:02:00.000Z",
      }),
      writeBankActivityDocuments(mutated.fixture.env, {
        metadataChanges: 1,
        at: "2026-10-05T17:02:00.000Z",
      }),
    ]);
    assert.equal(controlComplete.complete_sweep, true, "an unchanged generation completes on its second pass");
    assert.equal(restarted.complete_sweep, false, "metadata changed between passes, so the sweep must restart");
    assert.equal(restarted.ingest_calls, BANK_ACTIVITY_DOCUMENT_CAP);
    const restartedCursor = JSON.parse(mutated.fixture.first(
      "SELECT sync_cursor FROM sources WHERE name='bank_activity'",
    ).sync_cursor);
    assert.notEqual(restartedCursor.ledger_marker, markerBefore);

    const completed = await writeBankActivityDocuments(mutated.fixture.env, {
      metadataChanges: 1,
      at: "2026-10-05T17:03:00.000Z",
    });
    assert.equal(completed.complete_sweep, true);
    assert.equal(mutated.fixture.first(
      "SELECT COUNT(*) AS n FROM documents WHERE source='bank_activity' AND title LIKE '%Everyday checking%'",
    ).n, 0);
    assert.equal(mutated.fixture.first(
      "SELECT COUNT(*) AS n FROM documents WHERE source='bank_activity' AND title LIKE '%Synthetic Fixture Bank%'",
    ).n, 0);
    assert.equal(mutated.fixture.first(
      `SELECT COUNT(*) AS n FROM documents d JOIN chunks c ON c.doc_uid=d.doc_uid AND c.chunk_ix=0
        WHERE d.source='bank_activity' AND c.text LIKE '%Primary fixture entity%'`,
    ).n, 0);
  } finally {
    control.fixture.close();
    mutated.fixture.close();
  }
});

test("the bounded sweep marker covers full owned-account and account-link state", async () => {
  const { fixture } = await promotedFixture();
  try {
    addHistoricalMonths(fixture);
    const initial = await writeBankActivityDocuments(fixture.env, {
      committedPromotions: 1,
      at: "2026-10-05T17:10:00.000Z",
    });
    assert.equal(initial.complete_sweep, false, "the marker control reached a bounded partial sweep");
    const plaidOnly = JSON.parse(fixture.first(
      "SELECT sync_cursor FROM sources WHERE name='bank_activity'",
    ).sync_cursor).ledger_marker;
    fixture.raw(
      `INSERT INTO fin_accounts
        (account_slug,entity_slug,institution,label,account_kind,balance_role,mask,currency,
         feed_mode,provenance,basis_state,recorded_at,source_feed)
       VALUES ('marker-manual',?,'Fixture Bank','Manual marker account','checking','asset','8899','EUR',
         'manual','owner_stated','confirmed','2026-10-05T17:10:30.000Z','manual:marker')`,
      PRIMARY_ENTITY,
    );
    const accountRestart = await writeBankActivityDocuments(fixture.env, {
      metadataChanges: 1,
      at: "2026-10-05T17:11:00.000Z",
    });
    assert.equal(accountRestart.complete_sweep, false);
    const withManual = JSON.parse(fixture.first(
      "SELECT sync_cursor FROM sources WHERE name='bank_activity'",
    ).sync_cursor).ledger_marker;
    assert.notEqual(withManual, plaidOnly, "a non-Plaid owned account restarts the traversal");

    const live = fixture.first(
      "SELECT account_slug FROM fin_accounts WHERE mask='0042' AND superseded_by_id IS NULL",
    );
    assert.ok(live?.account_slug, "the live link endpoint exists");
    fixture.raw(
      `INSERT INTO fin_account_links
        (tenant_id,manual_account_slug,live_account_slug,identity_json,link_plan_hash,linked_at)
       VALUES ('primary','marker-manual',?,'[]',?,'2026-10-05T17:11:30.000Z')`,
      live.account_slug,
      "b".repeat(64),
    );
    const linkRestart = await writeBankActivityDocuments(fixture.env, {
      metadataChanges: 1,
      at: "2026-10-05T17:12:00.000Z",
    });
    assert.equal(linkRestart.complete_sweep, false);
    const linked = JSON.parse(fixture.first(
      "SELECT sync_cursor FROM sources WHERE name='bank_activity'",
    ).sync_cursor).ledger_marker;
    assert.notEqual(linked, withManual, "a committed account link restarts the traversal");

    fixture.raw(
      `UPDATE fin_account_links SET unlinked_at='2026-10-05T17:12:30.000Z',unlink_plan_hash=?
        WHERE manual_account_slug='marker-manual' AND live_account_slug=? AND unlinked_at IS NULL`,
      "c".repeat(64),
      live.account_slug,
    );
    const unlinkRestart = await writeBankActivityDocuments(fixture.env, {
      metadataChanges: 1,
      at: "2026-10-05T17:13:00.000Z",
    });
    assert.equal(unlinkRestart.complete_sweep, false);
    const unlinked = JSON.parse(fixture.first(
      "SELECT sync_cursor FROM sources WHERE name='bank_activity'",
    ).sync_cursor).ledger_marker;
    assert.notEqual(unlinked, linked, "a committed unlink restarts the traversal");
  } finally {
    fixture.close();
  }
});

test("coverage, freshness, health inventory, and entity scope remain honest through backfill", async (t) => {
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-10-05T17:00:00.000Z')});
  const fixture = await newFixture();
  const provider = new BankActivityPlaidFake();
  try {
    const control = await search(fixture, { q: "bank activity September 2026", source: "bank_activity" });
    assert.notEqual(control.status, "unavailable");
    assert.equal(control.degraded, undefined);

    await prepareBlocked(fixture, provider);
    assignDirectly(fixture);
    const previousFetch = globalThis.fetch;
    globalThis.fetch = provider.fetch.bind(provider);
    try { await runScheduled(fixture); } finally { globalThis.fetch = previousFetch; }

    addHistoricalMonths(fixture);
    const partial = await writeBankActivityDocuments(fixture.env, {
      committedPromotions: 1,
      at: "2026-10-05T17:01:00.000Z",
    });
    assert.equal(partial.ingest_calls, BANK_ACTIVITY_DOCUMENT_CAP);
    assert.equal(partial.complete_sweep, false);
    const mid = await coverageGapReport(fixture.env);
    const midBankGaps = mid.gaps.filter((gap) => gap.source === "bank_activity");
    assert.deepEqual(midBankGaps.map((gap) => gap.type), ["sync_broken", "never_synced", "history_unproven"]);

    const firstCursor = JSON.parse(fixture.first(
      "SELECT sync_cursor FROM sources WHERE name='bank_activity'",
    ).sync_cursor);
    fixture.raw(
      `UPDATE bank_feed_items SET cursor='cursor-bank-activity-concurrent',
         cursor_updated_at='2026-10-05T17:01:30.000Z' WHERE item_ref='item-bank-activity'`,
    );
    fixture.raw(
      `UPDATE fin_transactions SET amount_minor=amount_minor+1,recorded_at='2026-10-05T17:01:30.000Z'
        WHERE txn_uid='plaid:october-0'`,
    );
    const restarted = await writeBankActivityDocuments(fixture.env, {
      committedPromotions: 1,
      at: "2026-10-05T17:02:00.000Z",
    });
    assert.equal(restarted.complete_sweep, false);
    assert.equal(restarted.updated, 1);
    const restartedCursor = JSON.parse(fixture.first(
      "SELECT sync_cursor FROM sources WHERE name='bank_activity'",
    ).sync_cursor);
    assert.notEqual(restartedCursor.ledger_marker, firstCursor.ledger_marker);

    const completed = await writeBankActivityDocuments(fixture.env, {
      committedPromotions: 1,
      at: "2026-10-05T17:03:00.000Z",
    });
    assert.equal(completed.complete_sweep, true);
    await drain(fixture);
    const after = await search(fixture, { q: "bank activity September 2026", source: "bank_activity" });
    assert.equal(after.status, "coverage_incomplete", "provider gaps survive a completed document projection");
    assert.equal(after.degraded, control.degraded);
    assert.deepEqual((after.gaps || []).filter((gap) => gap.source === "bank_activity").map((gap) => gap.type),
      ["never_synced"], "completed documents do not certify a complete provider sync");

    // First prove the original partial-read gaps above, then reach a current
    // provider read as the green control. Moving it before those checks would
    // erase the very missing-sync evidence the negative arm is meant to prove.
    // Resuming a staged historical page proves its rows, not a current poll.
    // This freshness control needs a separate complete current provider read.
    fixture.raw("UPDATE plaid_reconciliation SET due_at='2026-10-05T17:00:00.000Z'");
    const current=await runPlaidFeedSlice(fixture.env,{
      fetchImpl:provider.fetch.bind(provider),now:'2026-10-05T17:00:00.000Z',
    });
    assert.equal(current.items[0]?.ok,true,'fresh provider control reached');
    assert.equal(fixture.first('SELECT last_successful_sync_at FROM bank_feed_health').last_successful_sync_at,
      '2026-10-05T17:00:00.000Z');


    const primary = await search(fixture, {
      q: "Fixture Bakery Supply",
      source: "bank_activity",
      entity_slug: PRIMARY_ENTITY,
    });
    const secondary = await search(fixture, {
      q: "Fixture Bakery Supply",
      source: "bank_activity",
      entity_slug: SECONDARY_ENTITY,
    });
    assert.equal(primary.degraded, "vector");
    assert.equal(primary.degraded_reason, "entity-vector-authority-unindexed");
    assert.ok(primary.results.length > 0);
    assert.ok(primary.results.every((row) => row.entity_slug === PRIMARY_ENTITY));
    assert.ok(secondary.results.length > 0);
    assert.ok(secondary.results.every((row) => row.entity_slug === SECONDARY_ENTITY));

    // The current pull invalidates the old document sweep. Complete the new
    // bounded projection before asserting its independent sweep receipt.
    let refreshed;
    for(let slice=0;slice<4;slice++) {
      refreshed=await writeBankActivityDocuments(fixture.env,{committedPromotions:1,at:'2026-10-05T17:04:00.000Z'});
      if(refreshed.complete_sweep)break;
    }
    assert.equal(refreshed.complete_sweep,true,'green current-read projection completes its own sweep');
    const syncAt=fixture.first("SELECT MIN(last_successful_sync_at) AS at FROM bank_feed_health").at;
    const freshness = await freshnessReport(fixture.env, {now:Date.parse(syncAt || "2026-10-05T17:00:00.000Z")+49*3600_000});
    const bankSource = freshness.sources.find((source) => source.name === "bank_activity");
    assert.equal(bankSource.documents, 15);
    // Derived documents cannot make a bank feed manual or advance its sync clock.
    assert.equal(bankSource.state, syncAt ? "stale" : "never_synced");
    assert.equal(bankSource.expected_every_days, 1);
    assert.equal(bankSource.source_status, "ready");
    assert.equal(typeof bankSource.last_complete_sweep_at, "string");

    const documentsResponse = await ownerGet(fixture, "/api/admin/brain/documents");
    assert.equal(documentsResponse.status, 200);
    const documents = await documentsResponse.json();
    assert.match(JSON.stringify(documents), /bank_activity/);
  } finally {
    fixture.close();
  }
});
