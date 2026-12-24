import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { ledgerCashPosition } from "../src/lib/fin-d1.js";
import { cashSql, day } from "./helpers/balances-high-fixture.mjs";
import { SURFACES } from "./helpers/money-surfaces.mjs";
import { runSavedReport } from "../src/lib/saved-reports.js";
import { answerSelfcheck } from "../src/lib/answer-selfcheck.js";
import { withLedgerAnswer } from "../src/lib/ledger-answer.js";
import { queryMoney } from "../src/lib/money-query.js";
import { overviewMoney } from "../src/lib/money-overview.js";
import { normalisePlaidAccount } from "../src/lib/plaid-protocol.js";
import {
  ACCOUNTS, ANSWER_KEY, BALANCES, EXTRA_BALANCE_ACCOUNTS, LAST_SYNCED_AT, NOW, OWNER_TIME_ZONE,
} from "./fixtures/everyday-money-balance-key.mjs";

function productFixture(t) {
  const sqlite = new DatabaseSync(":memory:");
  const migrationRoot = new URL("../../migrations/d1/", import.meta.url);
  for (const sourceFile of readdirSync(migrationRoot).filter(name => name.endsWith(".sql")).sort()) {
    sqlite.exec(readFileSync(new URL(sourceFile, migrationRoot), "utf8"));
  }
  const seen = [];
  const execute = (sql, binds, mode) => {
    seen.push(sql);
    const statement = sqlite.prepare(sql);
    if (mode === "first") return statement.get(...binds) ?? null;
    if (mode === "all") return { results: statement.all(...binds) };
    const result = statement.run(...binds);
    return { success: true, results: [], meta: { changes: Number(result.changes) } };
  };
  const prepare = (sql, binds = []) => ({
    sql, binds,
    bind: (...args) => prepare(sql, args),
    first: async () => execute(sql, binds, "first"),
    all: async () => execute(sql, binds, "all"),
    run: async () => execute(sql, binds, "run"),
  });
  let modelCalls = 0;
  const env = {
    BRAIN_TIMEZONE: OWNER_TIME_ZONE,
    AI: { async run() { modelCalls++; throw new Error("the model must not draft ledger figures"); } },
    DB: {
      prepare,
      async batch(statements) {
        sqlite.exec("BEGIN");
        try {
          const results = statements.map(statement => execute(statement.sql, statement.binds,
            /^\s*(?:SELECT|WITH|PRAGMA)\b/i.test(statement.sql) ? "all" : "run"));
          sqlite.exec("COMMIT");
          return results;
        } catch (error) {
          sqlite.exec("ROLLBACK");
          throw error;
        }
      },
    },
  };
  const raw = (sql, ...binds) => sqlite.prepare(sql).run(...binds);
  raw(`INSERT INTO fin_entities
    (entity_slug,legal_name,kind,relationship,provenance,basis_state,recorded_at)
    VALUES ('owner-unit','Owner unit','business','owned','owner_stated','confirmed',?)`, NOW);
  raw(`INSERT INTO bank_feed_items
    (item_ref,institution_label,access_ciphertext,access_iv,environment,connected_at,last_synced_at)
    VALUES ('fixture-feed','Institution unit',?,?,'production',?,?)`, "A".repeat(24), "B".repeat(12), NOW, LAST_SYNCED_AT);
  for (const account of ACCOUNTS) {
    raw(`INSERT INTO fin_accounts
      (account_slug,entity_slug,institution,label,account_kind,balance_role,mask,feed_mode,provenance,source_feed,basis_state,recorded_at)
      VALUES (?,'owner-unit','Institution unit',?,?,?,?,?,'feed','bank-feed:fixture-feed','confirmed',?)`,
    account.slug, `${account.kind} unit`, account.kind, account.role, account.mask, "live", NOW);
    raw(`INSERT INTO fin_account_coverage
      (account_slug,coverage_status,covered_from,covered_to,computed_at,provenance,source_feed,basis_state,recorded_at)
      VALUES (?,'complete','2026-09-01','2026-10-29',?,'feed','bank-feed:fixture-feed','confirmed',?)`,
    account.slug, NOW, NOW);
  }
  for (const balance of BALANCES) {
    raw(`INSERT INTO fin_balance_snapshots
      (account_slug,as_of_date,current_minor,provenance,source_feed,basis_state,recorded_at)
      VALUES (?,?,?,'feed','bank-feed:fixture-feed','confirmed',?)`,
    balance.account, balance.day, balance.amount, NOW);
  }
  const f = { env, seen, fallbackCalls: 0, sqlite, modelCalls: () => modelCalls };
  f.addBalanceAccount = account => {
    raw(`INSERT INTO fin_accounts
      (account_slug,entity_slug,institution,label,account_kind,balance_role,mask,feed_mode,provenance,source_feed,basis_state,recorded_at)
      VALUES (?,'owner-unit','Institution unit',?,?,?,?,?,'feed','bank-feed:fixture-feed','confirmed',?)`,
    account.slug, `${account.kind} unit`, account.kind, account.role, account.mask, "live", NOW);
    raw(`INSERT INTO fin_account_coverage
      (account_slug,coverage_status,covered_from,covered_to,computed_at,provenance,source_feed,basis_state,recorded_at)
      VALUES (?,'complete','2026-09-01','2026-10-29',?,'feed','bank-feed:fixture-feed','confirmed',?)`,
    account.slug, NOW, NOW);
    raw(`INSERT INTO fin_balance_snapshots
      (account_slug,as_of_date,current_minor,provenance,source_feed,basis_state,recorded_at)
      VALUES (?,?,?,'feed','bank-feed:fixture-feed','confirmed',?)`,
    account.slug, account.day, account.amount, NOW);
  };
  f.ask = async (question, options = {}) => {
    const before = seen.length;
    const response = await withLedgerAnswer({
      env, question, ...options, now: Date.parse(NOW), grantScope: { all: true }, scopePrincipalKind: "owner",
    }, async gap => {
      f.fallbackCalls++;
      return Response.json({ route: "documents", gap, answer: null, citations: [], gaps: gap ? [gap] : [] });
    });
    return { body: await response.json(), sql: seen.slice(before) };
  };
  t.after(() => sqlite.close());
  return f;
}

const reachedAccounts = result => result.sql.some(sql => /FROM fin_accounts/.test(sql));

test('SQL coverage, overview and think agree on the posted Plaid business balance update', async t => {
  const f = productFixture(t);
  const plaid = normalisePlaidAccount({ account_id: 'synthetic-business-1101', name: 'Business checking', mask: '1101',
    type: 'depository', subtype: 'checking', balances: { current: 5432.10, available: 5210.13, iso_currency_code: 'USD' } });
  f.sqlite.prepare("UPDATE fin_accounts SET external_ref=? WHERE account_slug='checking-unit'").run(plaid.providerAccountId);
  f.sqlite.prepare(`INSERT INTO plaid_account_entity_assignments
    (item_ref,provider_account_id,account_ref,entity_slug,discovered_at,last_seen_at,assigned_at,updated_at)
    VALUES ('fixture-feed',?,?,'owner-unit',?,?,?,?)`)
    .run(plaid.providerAccountId, 'acct_' + '1'.repeat(32), LAST_SYNCED_AT, NOW, NOW, NOW);
  const options = { now: () => Date.parse(NOW) };
  for (const [status, lastSync] of [['connected', LAST_SYNCED_AT], ['reauth_required', null]]) {
    f.sqlite.prepare('UPDATE bank_feed_items SET status=?, status_detail=?').run(status, lastSync ? null : 'Synthetic reconnect');
    const coverage = await queryMoney(f.env, { sql: "SELECT last_sync,last_observed_at FROM coverage WHERE account_slug='checking-unit'" }, options);
    const overview = await overviewMoney(f.env, options);
    const { body } = await f.ask('What are my bank balances?');
    const account = body.ledger.accounts.find(row => row.account_mask === plaid.mask);
    assert.deepEqual(coverage.rows.map(row => ({ ...row })), [{ last_sync: lastSync, last_observed_at: NOW }]);
    assert.equal(overview.accounts.find(row => row.account_slug === 'checking-unit').last_sync, lastSync);
    assert.equal(account.last_synced_at, lastSync);
    assert.equal(account.current_minor, 543210);
    assert.equal(account.balance_recorded_at, NOW);
    assert.match(body.answer, /\$5,432\.10/);
  }
});

test('business balance shows when the stored observation was recorded without a bank sync', async t => {
  const f = productFixture(t);
  const recorded = '2026-10-29T17:42:00.000Z';
  f.sqlite.exec("UPDATE fin_accounts SET feed_mode='manual', source_feed=NULL, provenance='owner_stated'");
  f.sqlite.prepare("UPDATE fin_balance_snapshots SET recorded_at=?, source_feed=NULL, provenance='owner_stated'").run(recorded);
  const { body } = await f.ask('What are my bank balances?');
  assert.equal(body.ledger.kind, 'balance');
  const account = body.ledger.accounts.find(row => row.account_mask === '1101');
  assert.equal(account.current_minor, 543210);
  assert.equal(account.as_of, '2026-10-29');
  assert.equal(account.last_synced_at, null);
  assert.equal(account.balance_recorded_at, recorded);
  assert.match(body.answer, /\$5,432\.10 as of October 29; balance saved October 29 at 10:42 AM; bank sync time unavailable/);
});

test("EA-R5 balance leads plainly and gives each account's latest synced dated value", async t => {
  const f = productFixture(t);
  const control = await f.ask("Show me all my bank balances.");
  const positive = await f.ask("What's my balance?");
  const fallbackBefore = f.fallbackCalls;
  const negative = await f.ask("What is my balance at the named bank?");

  assert.equal(control.body.ledger?.kind, "balance", "green balance phrasing reached the ledger");
  assert.ok(control.sql.some(sql => /fin_balance_snapshots/.test(sql)), "green control reached balance SQL");
  assert.equal(positive.body.ledger?.kind, "balance");
  assert.ok(positive.sql.some(sql => /fin_balance_snapshots/.test(sql)), "positive reached balance SQL");
  assert.equal(negative.body.route, "documents");
  assert.equal(f.fallbackCalls, fallbackBefore + 1, "negative sibling reached one fallback decision");
  assert.equal(reachedAccounts(negative), false);
  assert.deepEqual(positive.body.ledger.accounts.map(account => [
    account.account_mask, account.current_minor, account.as_of, account.last_synced_at,
  ]), ANSWER_KEY.balances);
  assert.match(positive.body.answer, /^Your latest synced balances are below\./);
  assert.equal(positive.body.citations.length, positive.body.ledger.accounts.length);
  const expectedLines = [
    "checking unit (your account ending 1101): $5,432.10 as of October 29; last updated October 29 at 10:00 AM [1].",
    "savings unit (your account ending 2202): $2,100.45 as of October 28; last updated October 29 at 10:00 AM [2].",
    "card unit (your account ending 3303): $812.34 as of October 29; last updated October 29 at 10:00 AM [3].",
    "loan unit (your account ending 4404): $12,000.00 as of October 27; last updated October 29 at 10:00 AM [4].",
  ];
  const assertBalanceLines = answer => assert.deepEqual(
    answer.split("\n").filter(line => line.includes("$")), expectedLines,
    "every displayed balance retains its account, amount, observation date, sync time and citation");
  assertBalanceLines(positive.body.answer);
  for (const line of expectedLines) {
    const wrongDate = positive.body.answer.replace(line, line.replace(/as of October \d+/, "as of October 31"));
    assert.notEqual(wrongDate, positive.body.answer, "the dated account line was reached");
    assert.throws(() => assertBalanceLines(wrongDate), { code: "ERR_ASSERTION" },
      "a wrong observation date must fail the same complete-line assertion");
  }
  assert.equal(f.modelCalls(), 0);
});

test("R1W-003 a six-account answer shows and cites every recorded balance", async t => {
  const f = productFixture(t);
  for (const account of EXTRA_BALANCE_ACCOUNTS) f.addBalanceAccount(account);
  const result = await f.ask("What are my account balances?");

  assert.equal(result.body.ledger?.kind, "balance", "six-account fixture reached the balance decision");
  assert.ok(result.sql.some(sql => /fin_balance_snapshots/.test(sql)), "six-account fixture reached balance SQL");
  assert.equal(result.body.ledger.accounts.length, 6, "all six structured balances were read");
  assert.equal(result.body.citations.length, 6, "all six balance observations are cited");
  const valueLines = result.body.answer.split("\n").filter(line => line.includes("$"));
  assert.equal(valueLines.length, 6, "every recorded balance is shown");
  assert.ok(valueLines.every(line => /\[\d+\]\.$/.test(line)), "every shown value has a citation marker");
  assert.doesNotMatch(result.body.answer, /and \d+ more accounts/);
  assert.deepEqual(result.body.answer.match(/Want[^?\n]*\?/g), ['Want help refreshing the bank connection for a newer balance?']);
  assert.match(result.body.answer, /\$654\.32/);
});

test("R1W-003 five-account control shows and cites every value without a remainder clause", async t => {
  const f = productFixture(t);
  f.addBalanceAccount(EXTRA_BALANCE_ACCOUNTS[0]);
  const result = await f.ask("What are my account balances?");

  assert.equal(result.body.ledger?.kind, "balance", "five-account control reached the balance decision");
  assert.ok(result.sql.some(sql => /fin_balance_snapshots/.test(sql)), "five-account control reached balance SQL");
  assert.equal(result.body.ledger.accounts.length, 5);
  assert.equal(result.body.citations.length, 5);
  const valueLines = result.body.answer.split("\n").filter(line => line.includes("$"));
  assert.equal(valueLines.length, 5);
  assert.ok(valueLines.every(line => /\[\d+\]\.$/.test(line)));
  assert.doesNotMatch(result.body.answer, /and \d+ more accounts/);
  assert.match(result.body.answer, /\$7,654\.32/);
});

// The source account and the observation have independent feed identities.
// Keep the same migrated book for the snapshot, money tools and owner answers.
const today = "2026-10-29", prior = "2026-10-28";
const cashClock = { now: () => Date.parse(NOW) };
function bankBook(t) {
  const f = productFixture(t);
  t.mock.method(Date, "now", cashClock.now);
  const ask = f.ask;
  f.ask = question => ask(question, { callLLM: async () => ({ content: [{ type: "text",
    text: JSON.stringify({ intents: [{ kind: "balance", account_hint: null, direction: null,
      count: null, vendor_text: null, amount_text: null, date_text: null, period: { type: "none" } }] }) }] }) });
  f.env.ANTHROPIC_API_KEY = "synthetic-only";
  f.env.RERANK_MODEL = "claude-haiku-4-5-20251001";
  f.sqlite.exec(`INSERT INTO bank_feed_items(item_ref,access_ciphertext,access_iv,environment,connected_at,last_synced_at)
    SELECT 'second',access_ciphertext,access_iv,environment,connected_at,last_synced_at FROM bank_feed_items;
    UPDATE fin_accounts SET source_feed='bank-feed:second' WHERE account_slug='savings-unit';
    UPDATE fin_balance_snapshots SET source_feed='bank-feed:second',as_of_date='2026-10-29' WHERE account_slug='savings-unit';
    UPDATE fin_account_coverage SET source_feed='bank-feed:second' WHERE account_slug='savings-unit';`);
  f.remove = (ref = "second", when = NOW) => assert.equal(f.sqlite.prepare(`UPDATE bank_feed_items
    SET status='removed',removed_at=?,status_detail='Disconnected locally' WHERE tenant_id='primary' AND item_ref=?`).run(when, ref).changes, 1);
  f.cash = asOf => ledgerCashPosition(f.env, { asOf });
  f.balances = (args = {}) => queryMoney(f.env, { preset: "balances", ...args }, cashClock);
  return f;
}

test("cash drops a removed feed before deciding the date, coverage or currency", async t => {
  const f = bankBook(t);
  for (const state of ["connected", "error", "reauth_required", "permission_revoked"]) {
    f.sqlite.prepare("UPDATE bank_feed_items SET status=?,status_detail='Attention' WHERE item_ref='second'").run(state);
    assert.equal((await f.cash()).total_minor, 753255, state);
  }
  const history = () => f.sqlite.prepare("SELECT * FROM fin_balance_snapshots ORDER BY id").all();
  const saved = history();
  f.remove();
  const result = await f.cash();
  assert.equal(result.total_minor, 543210);
  assert.deepEqual([result.accounts_covered, result.accounts_considered, result.complete, result.missing], [1, 1, true, []]);
  assert.deepEqual(result.removed, [{ account_slug: "savings-unit", label: "savings unit", reason: "bank_removed", last_confirmed_as_of: today }]);
  assert.deepEqual(history(), saved);
  assert.equal((await ledgerCashPosition(f.env, { entitySlug: "other-unit" })).accounts_considered, 0);
  f.sqlite.exec("UPDATE fin_balance_snapshots SET currency='EUR' WHERE account_slug='savings-unit'");
  for (const date of [prior, "2026-10-30"]) {
    f.sqlite.prepare("UPDATE fin_balance_snapshots SET as_of_date=? WHERE account_slug='checking-unit'").run(date);
    const moved = await f.cash();
    assert.deepEqual([moved.total_minor, moved.as_of, moved.complete, moved.missing.length], [543210, date, true, 0]);
  }
  f.remove("fixture-feed");
  const empty = await f.cash();
  assert.deepEqual([empty.total_minor, empty.as_of, empty.removed.length, empty.accounts_considered, empty.missing], [null, null, 2, 0, []]);
  f.sqlite.exec("DELETE FROM fin_balance_snapshots WHERE account_slug='savings-unit'");
  const neverRead = await f.cash();
  assert.equal(neverRead.removed.find(row => row.account_slug === "savings-unit").last_confirmed_as_of, null);
});

test("nothing removed: two balances saved for one day give Home the same cash as every other place", async t => {
  const f = bankBook(t);
  const second = f.sqlite.prepare(`INSERT INTO fin_balance_snapshots(account_slug,as_of_date,current_minor,provenance,source_doc_uid,basis_state,recorded_at)
    VALUES ('savings-unit',?,99,?,?,'confirmed',?)`);
  second.run(today, "extracted", "document", today + "T08:00:00.000Z"); // the bank read later that day
  assert.equal((await f.balances()).cash[0].total_minor, 753255);
  assert.equal((await f.cash()).total_minor, 753255);
  second.run(today, "owner_stated", null, "2026-10-29T23:59:00.000Z"); // the owner typed the newest one
  assert.equal((await f.balances()).cash[0].total_minor, 543309);
  assert.equal((await f.cash()).total_minor, 543309);
});

test("removal respects the owner day, exact Item and tenant and keeps prior questions intact", async t => {
  const f = bankBook(t);
  f.sqlite.prepare("UPDATE fin_balance_snapshots SET as_of_date=?").run(prior);
  f.sqlite.exec(`INSERT INTO bank_feed_items(tenant_id,item_ref,access_ciphertext,access_iv,environment,connected_at,status,removed_at,status_detail)
    SELECT 'other',item_ref,access_ciphertext,access_iv,environment,connected_at,'removed',connected_at,'Removed' FROM bank_feed_items;`);
  const old = await f.cash(prior);
  assert.equal(old.total_minor, 753255);
  const past = await f.balances(day(prior));
  assert.equal(past.cash[0].total_minor, 753255);
  f.remove("second", "2026-10-30T01:00:00.000Z"); // still the 29th in Phoenix
  assert.deepEqual(await f.cash(prior), old);
  assert.deepEqual((await f.balances(day(prior))).cash, past.cash);
  const onRemovalDay = await f.cash(today);
  assert.deepEqual([onRemovalDay.total_minor, onRemovalDay.accounts_considered, onRemovalDay.removed[0].reason],
    [null, 1, "bank_removed"]); // the active observation is a day older
  assert.equal((await f.cash()).total_minor, 543210);
  assert.equal((await f.balances()).cash[0].total_minor, 543210);
  const raw = await queryMoney(f.env, {sql:"SELECT account_slug,current_minor FROM fin_balance_snapshots ORDER BY account_slug"}, cashClock);
  assert.equal(raw.rows.length, 4);
  assert.equal(raw.rows.find(row => row.account_slug === "savings-unit").current_minor, 210045);
});

test("a bank removed today stays in every earlier day of a balance history", async t => {
  const f = bankBook(t);
  for (const date of ["2026-08-31", "2026-09-30"]) f.sqlite.prepare(`INSERT INTO fin_balance_snapshots(account_slug,as_of_date,
    current_minor,provenance,source_feed,basis_state,recorded_at) SELECT account_slug,?,current_minor,provenance,source_feed,basis_state,recorded_at
    FROM fin_balance_snapshots WHERE as_of_date=? AND account_slug IN ('checking-unit','savings-unit')`).run(date, today);
  const read = async (sql, args) => (await queryMoney(f.env, { sql, ...args }, cashClock)).rows;
  const total = "SUM(current_minor) AS cash_minor FROM fin_balance_snapshots WHERE account_slug IN ('checking-unit','savings-unit')";
  const history = [
    [`SELECT as_of_date,${total} AND as_of_date BETWEEN '2026-08-01' AND '${today}' GROUP BY as_of_date ORDER BY as_of_date`],
    [`SELECT as_of_date,${total} GROUP BY 1 ORDER BY 1`, { period_from: "2026-08-01", period_to: today }],
    [`SELECT substr(as_of_date,1,7) AS month,${total} AND as_of_date IN ('2026-08-31','2026-09-30','${today}') GROUP BY month ORDER BY month`],
    [`SELECT as_of_date,current_minor FROM fin_balance_snapshots WHERE account_slug='savings-unit' AND as_of_date<='${today}' ORDER BY as_of_date`],
    [`SELECT ${total} AND substr(as_of_date,1,7)='2026-09'`],
  ];
  const earlier = async () => { const out = []; for (const [sql, args] of history)
    out.push((await read(sql, args)).filter(row => ![today, "2026-10"].includes(row.as_of_date ?? row.month))); return out; };
  const saved = await earlier();
  assert.deepEqual(saved.map(rows => [rows.length, rows[0].cash_minor ?? rows[0].current_minor]), [[2, 753255], [2, 753255], [2, 753255], [2, 210045], [1, 753255]]);
  f.remove();
  assert.deepEqual(await earlier(), saved);
  // The latest saved balance of each account is still a question about today.
  for (const [since, inner] of [["2026-10-01", "WHERE as_of_date>='2026-10-01'"], ["any day", ""]]) assert.equal((await read(`SELECT SUM(current_minor) AS cash_minor
    FROM (SELECT b.*,ROW_NUMBER() OVER (PARTITION BY account_slug ORDER BY as_of_date DESC) AS place FROM fin_balance_snapshots b ${inner})
    WHERE place=1 AND account_slug IN ('checking-unit','savings-unit')`))[0].cash_minor, 543210, since);
  // So is a total read beside the coverage list (the guide asks for it) or beside payments of another month.
  for (const [beside, join, count] of [["coverage", "JOIN coverage c ON c.tenant_id=a.tenant_id AND c.account_slug=a.account_slug", ""],
    ["payments", "", ",(SELECT COUNT(*) FROM txn WHERE posted_on BETWEEN '2026-09-01' AND '2026-09-30') AS payments"]])
    assert.equal((await read(`SELECT SUM(b.current_minor) AS cash_minor${count} FROM fin_accounts a ${join} JOIN fin_balance_snapshots b ON b.id=(
      SELECT x.id FROM fin_balance_snapshots x WHERE x.tenant_id=a.tenant_id AND x.account_slug=a.account_slug ORDER BY x.as_of_date DESC,x.id DESC LIMIT 1)
      WHERE a.superseded_by_id IS NULL AND a.account_kind IN ('checking','savings')`))[0].cash_minor, 543210, beside);
});

for (const source of ["owner", "statement", "another feed"]) test("keeps an independent balance from " + source, async t => {
  const f = bankBook(t);
  f.remove();
  f.sqlite.prepare("UPDATE fin_balance_snapshots SET as_of_date=? WHERE account_slug='checking-unit'").run(prior);
  if (source === "statement") f.sqlite.prepare(`INSERT INTO fin_statements(statement_uid,account_slug,period_start,period_end,
    closing_balance_minor,parse_state,provenance,source_doc_uid,basis_state,recorded_at)
    VALUES ('statement','savings-unit','2026-10-01',?,995,'parsed','extracted','document','confirmed',?)`).run(prior, NOW);
  else f.sqlite.prepare(`INSERT INTO fin_balance_snapshots(account_slug,as_of_date,current_minor,provenance,source_feed,basis_state,recorded_at)
    VALUES ('savings-unit',?,995,?,?,'confirmed',?)`).run(prior, source === "owner" ? "owner_stated" : "feed",
      source === "owner" ? null : "bank-feed:fixture-feed", NOW);
  const position = await f.cash();
  assert.deepEqual([position.total_minor,position.as_of,position.complete,position.removed], [544205,prior,true,[]]);
  assert.equal((await f.balances()).cash[0].total_minor, 544205);
  const asked = await f.ask("How much cash do I have without card debt?");
  assert.equal(asked.body.ledger?.cash_only?.total_minor, 544205);
});

test("the balance preset and guide query agree after removal, even on the bounded fallback", async t => {
  const f = bankBook(t);
  const args = { sql: cashSql(today), ...day(today) };
  assert.equal((await queryMoney(f.env, args, cashClock)).rows[0].cash_minor, 753255);
  f.remove();
  for (const options of [cashClock, { ...cashClock, maxBinds: 1 }]) {
    const result = await queryMoney(f.env, args, options);
    assert.equal(result.rows[0].cash_minor, 543210);
    assert.equal(result.rows[0].accounts, 1);
    const preset = await queryMoney(f.env, { preset: "balances" }, options);
    assert.equal(preset.cash[0].total_minor, 543210);
    assert.equal(preset.removed[0].reason, "bank_removed");
    assert.equal(preset.removed[0].last_confirmed_as_of, today);
    assert.doesNotMatch(preset.totals_text, /no balance is saved/);
  }
});

for (const [where, call] of SURFACES) test(where + " balances and overview keep removed accounts out of cash", async t => {
  const f = bankBook(t);
  f.env.ADMIN_KEY = "synthetic-only-key";
  f.env.SESSION_SIGNING_KEY = "synthetic-session-key-0123456789";
  f.remove();
  const {payload: totals} = await call(f.env, "brain_money_query", { preset: "balances" });
  const {payload: overview} = await call(f.env, "brain_money_overview");
  assert.equal(totals.cash[0].total_minor, 543210);
  assert.equal(totals.complete, true);
  assert.match(totals.totals_text, /bank removed/i);
  assert.equal(overview.accounts.find(row => row.account_slug === "checking-unit").balance, "$5,432.10");
  assert.equal(overview.accounts.find(row => row.account_slug === "savings-unit").balance, undefined);
  assert.equal(overview.removed[0].account_slug, "savings-unit");
  assert.doesNotMatch(JSON.stringify([totals,overview]), /210045|2,100\.45/);
});

for (const question of ["How much cash do I have without card debt?", "What are my bank balances?"]) test("Ask excludes only the removed cash source for " + question, async t => {
  const f = bankBook(t);
  const before = await f.ask(question);
  const total = body => question.includes("cash") ? body.ledger?.cash_only?.total_minor
    : body.ledger?.accounts?.filter(row => row.balance_group === "cash").reduce((n,row) => n + row.current_minor, 0);
  assert.equal(total(before.body), 753255, JSON.stringify(before.body.ledger ?? before.body.gaps));
  f.remove();
  const after = await f.ask(question);
  assert.ok(after.sql.some(sql => sql.includes("fin_balance_snapshots")));
  assert.equal(total(after.body), 543210);
  assert.equal(after.body.ledger.removed[0].reason, "bank_removed");
  assert.match(after.body.answer, /bank removed/i);
  assert.doesNotMatch(after.body.answer, /2,100\.45|confidence|\d+%/i);
  assert.equal(after.body.evidence_gate.complete, before.body.evidence_gate.complete);
  f.remove("fixture-feed");
  const empty = await f.ask(question);
  assert.equal(empty.body.ledger.kind, "balance");
  if (question.includes("cash")) assert.equal(empty.body.ledger.cash_only.total_minor, null);
  assert.match(empty.body.answer, /bank removed/i);
  assert.equal(f.fallbackCalls, 0);
});

test("the cash self-check measures the retained cash, including its independent count", async t => {
  const f = bankBook(t);
  f.remove();
  const result = await answerSelfcheck(f.env, { ...cashClock, question: 10 });
  assert.equal(result.money[0].question, 10);
  assert.equal(result.money[0].pass, true, JSON.stringify(result.money[0]));
});

test("a replacement bank link cannot revive the old bank's later observation", async t => {
  const f = bankBook(t);
  f.remove();
  f.sqlite.prepare("UPDATE fin_accounts SET source_feed='bank-feed:fixture-feed' WHERE account_slug='savings-unit'").run();
  f.sqlite.prepare("UPDATE fin_balance_snapshots SET as_of_date=? WHERE account_slug='checking-unit'").run(prior);
  f.sqlite.prepare(`INSERT INTO fin_balance_snapshots(account_slug,as_of_date,current_minor,provenance,source_feed,basis_state,recorded_at)
    VALUES ('savings-unit',?,995,'feed','bank-feed:fixture-feed','confirmed',?)`).run(prior, NOW);
  assert.equal((await f.cash()).total_minor, 544205);
  assert.equal((await f.balances()).cash[0].total_minor, 544205);
  const asked = await f.ask("How much cash do I have without card debt?");
  assert.equal(asked.body.ledger?.cash_only?.total_minor, 544205);
});

test("an account on another link keeps its newest reading: no balance yet, or an undone replacement", async t => {
  const f = bankBook(t);
  f.sqlite.exec(`INSERT INTO bank_feed_items(item_ref,access_ciphertext,access_iv,environment,connected_at,last_synced_at)
    SELECT 'other',access_ciphertext,access_iv,environment,connected_at,last_synced_at FROM bank_feed_items WHERE item_ref='second';
    UPDATE fin_accounts SET source_feed='bank-feed:other' WHERE account_slug='savings-unit';`);
  f.remove(); // this link brought the newest balance; the account itself is still linked
  const counts = async why => {
    const home = await f.cash();
    assert.deepEqual([home.total_minor, home.complete, home.removed], [753255, true, []], why);
    assert.equal((await f.balances()).cash[0].total_minor, 753255, why);
  };
  await counts("the new link sent no balance yet");
  // What rollbackReplacement leaves behind: the account is back on its old link,
  // which is broken and last read an older balance. The owner removed nothing.
  f.sqlite.exec("UPDATE bank_feed_items SET status='error',status_detail='Replacement rolled back.' WHERE item_ref='other'");
  f.sqlite.prepare(`INSERT INTO fin_balance_snapshots(account_slug,as_of_date,current_minor,provenance,source_feed,basis_state,recorded_at)
    VALUES ('savings-unit',?,995,'feed','bank-feed:other','confirmed',?)`).run(prior, NOW);
  await counts("the replacement was undone");
});

test("a chat connection limited to 26 accounts still gets its cash", async t => {
  const f = bankBook(t), slugs = ["checking-unit", "savings-unit"];
  while (slugs.length < 26) {
    const slug = "extra-" + slugs.length;
    f.sqlite.prepare(`INSERT INTO fin_accounts(account_slug,entity_slug,institution,label,account_kind,balance_role,mask,currency,feed_mode,status,provenance,source_feed,basis_state,recorded_at)
      SELECT ?1,entity_slug,institution,?1,account_kind,balance_role,mask,currency,feed_mode,status,provenance,source_feed,basis_state,recorded_at FROM fin_accounts WHERE account_slug='checking-unit'`).run(slug);
    f.sqlite.prepare(`INSERT INTO fin_balance_snapshots(account_slug,as_of_date,current_minor,provenance,source_feed,basis_state,recorded_at)
      SELECT ?,as_of_date,100,provenance,source_feed,basis_state,recorded_at FROM fin_balance_snapshots WHERE account_slug='checking-unit' AND as_of_date=?`).run(slug, today);
    slugs.push(slug);
  }
  if (f.sqlite.limits) f.sqlite.limits.exprDepth = 100; // Cloudflare's own value (workerd, sqlite-policy.h)
  const { connectorScopedEnvironment } = await import("../src/lib/connector-read-boundary.js");
  const { env } = await connectorScopedEnvironment({ ...f.env }, { dataBoundary: { categories: [null],
    sources: ["bank-feed:fixture-feed", "bank-feed:second"], accounts: slugs.map(account_slug => ({ tenant_id: "primary", account_slug })) } });
  const cash = async () => (await queryMoney(env, { preset: "balances" }, cashClock)).cash[0].total_minor;
  assert.equal(await cash(), 755655);
  f.remove();
  assert.equal(await cash(), 545610);
});

test("dated report lines retain last month and explain a removed bank today", async t => {
  const f = bankBook(t);
  const end = "2026-09-30";
  f.sqlite.prepare(`INSERT INTO fin_balance_snapshots(account_slug,as_of_date,current_minor,provenance,source_feed,basis_state,recorded_at)
    SELECT account_slug,?,current_minor,provenance,source_feed,basis_state,recorded_at
      FROM fin_balance_snapshots WHERE account_slug='savings-unit'`).run(end);
  const recipe = { name: "Position", owner_wording: "Show my bank balances", date_rule: "month_to_date",
    entity_filter: ["owner-unit"], output_shape: "table", sections: [{ title: "Balances", lines:
      ["checking", "savings"].map(id => ({ id, label: id, currency: "USD", source: {
        kind: "money", measure: "balance", account_slug: id + "-unit", balance_role: "asset" } })) }] };
  const read = as_of => runSavedReport(f.env, { recipe_json: JSON.stringify(recipe), version: 1 }, { as_of }, cashClock);
  const past = (await read(end)).lines[1];
  assert.equal(past.amount_minor, "210045");
  assert.equal((await read(today)).lines[1].amount_minor, "210045");
  f.remove();
  assert.deepEqual((await read(end)).lines[1], past);
  const result = await read(today);
  assert.equal(result.lines[0].amount_minor, "543210");
  assert.equal(result.lines[1].amount_minor, null);
  assert.match(result.markdown, /bank removed/i);
  assert.doesNotMatch(result.markdown, /2,100\.45/);
});

test("the owner's own disconnect leaves cash while the provider has not confirmed it", async t => {
  const f = bankBook(t);
  // What disconnectPlaidItem saves when the provider does not answer.
  f.sqlite.exec("UPDATE bank_feed_items SET status='permission_revoked',status_detail='Disconnect requested. Provider removal is pending.' WHERE item_ref='second'");
  assert.equal((await f.cash()).total_minor, 753255, "a permission the bank withdrew removes nothing");
  f.sqlite.prepare(`INSERT INTO plaid_revocation_outbox(tenant_id,item_ref,state,outcome_state,attempts,next_attempt_at,requested_at,updated_at)
    VALUES ('primary','second','retryable','unknown',1,?,?,?)`).run(NOW, NOW, NOW);
  const home = await f.cash(), preset = await f.balances();
  assert.deepEqual([home.total_minor, home.complete, home.removed.map(row => row.account_slug)], [543210, true, ["savings-unit"]]);
  assert.deepEqual([preset.cash[0].total_minor, preset.removed.map(row => row.account_slug)], [543210, ["savings-unit"]]);
  assert.equal((await f.balances(day(prior))).removed, undefined, "the day before the request is unchanged");
});

test("a named balance request cannot pick up a different removed account", async t => {
  const f = bankBook(t);
  f.remove();
  const retained = await f.balances({ account_slugs: ["checking-unit"] });
  assert.equal(retained.cash[0].total_minor, 543210);
  assert.equal(retained.removed, undefined);
  const gone = await f.balances({ account_slugs: ["savings-unit"] });
  assert.deepEqual(gone.cash, []);
  assert.equal(gone.removed[0].account_slug, "savings-unit");
  assert.equal(gone.accounts_not_found, undefined);
  assert.match(gone.totals_text, /bank removed/i);
  assert.doesNotMatch(gone.totals_text, /2,100\.45|no balance is saved/i);
});

test("mixed balance history keeps prior cash and excludes a removed bank from today's total", async t => {
  const f = bankBook(t);
  const insert = f.sqlite.prepare(`INSERT INTO fin_balance_snapshots
    (account_slug,as_of_date,current_minor,provenance,source_feed,basis_state,recorded_at)
    SELECT account_slug,?,?,'feed',source_feed,'confirmed',? FROM fin_accounts WHERE account_slug=?`);
  for (const [date, checking, savings] of [["2026-07-31", 100000, 50000], ["2026-09-30", 120000, 70000]]) {
    insert.run(date, checking, NOW, "checking-unit");
    insert.run(date, savings, NOW, "savings-unit");
  }
  f.sqlite.exec(`UPDATE fin_balance_snapshots SET current_minor=CASE account_slug
    WHEN 'checking-unit' THEN 130000 ELSE 75000 END WHERE account_slug IN ('checking-unit','savings-unit')
      AND as_of_date='2026-10-29'`);
  const source = `FROM fin_balance_snapshots b JOIN fin_accounts a
    ON a.tenant_id=b.tenant_id AND a.account_slug=b.account_slug WHERE a.account_kind IN ('checking','savings')`;
  const totals = `SELECT b.as_of_date, SUM(b.current_minor) AS cash_minor ${source} GROUP BY b.as_of_date ORDER BY b.as_of_date`;
  const read = async (sql, options = cashClock) => (await queryMoney(f.env, { sql }, options)).rows;
  const values = rows => rows.map(row => row.cash_minor);
  assert.deepEqual(values(await read(totals)), [150000, 190000, 205000]);
  f.remove("second", "2026-10-30T01:00:00.000Z"); // October 29 in the owner's time zone
  for (const options of [cashClock, { ...cashClock, maxBinds: 1 }]) {
    assert.deepEqual(values(await read(totals, options)), [150000, 190000, 130000]);
    const monthly = `SELECT substr(b.as_of_date,1,7) AS month, SUM(b.current_minor) AS cash_minor
      ${source} AND b.as_of_date IN ('2026-07-31','2026-09-30','2026-10-29') GROUP BY 1 ORDER BY 1`;
    assert.deepEqual(values(await read(monthly, options)), [150000, 190000, 130000]);
    const [pair] = await read(`SELECT SUM(CASE WHEN b.as_of_date='2026-09-30' THEN b.current_minor END) AS past_minor,
      SUM(CASE WHEN b.as_of_date='2026-10-29' THEN b.current_minor END) AS today_minor ${source}`, options);
    assert.deepEqual([pair.past_minor, pair.today_minor], [190000, 130000]);
  }
  const raw = await read("SELECT as_of_date,current_minor FROM fin_balance_snapshots WHERE account_slug='savings-unit' ORDER BY as_of_date");
  assert.deepEqual(raw.map(row => row.current_minor), [50000, 70000, 75000]);
});
