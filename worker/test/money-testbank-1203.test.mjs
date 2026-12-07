import assert from 'node:assert/strict';
import test from 'node:test';
import { overviewMoney } from '../src/lib/money-overview.js';
import { queryMoney } from '../src/lib/money-query.js';
import { boundMoneyQueryReply } from '../src/lib/money-query-contract.js';
import { withLedgerAnswer } from '../src/lib/ledger-answer.js';
import { finalizeOwnerLedgerAnswer } from '../src/lib/document-answer.js';
import { answerText } from '../src/lib/answer-render.js';
import { overviewFixture } from './helpers/money-overview-fixture.mjs';
import { fixture as historyFixture, NOW as HISTORY_NOW } from './fixtures/money-history-safety.mjs';

const POSTED = '2025-12-03';
const NOW = () => Date.parse('2025-12-31T18:00:00Z');
const PRODUCTION = 'production-checking';
const SANDBOX = 'synthetic-sandbox-checking';
const LABEL = 'test data (Plaid Sandbox)';

function mixedBook(t, bankEnvironment = 'production') {
  const f = overviewFixture(t);
  Object.assign(f.env, { BANK_FEED_PROVIDER: 'plaid', BANK_FEED_ENV: bankEnvironment, TEST: '1' });
  for (const [slug, bankEnvironment, amount] of [
    [PRODUCTION, 'production', 12345],
    [SANDBOX, 'sandbox', 54321],
  ]) {
    f.account(slug, 'live');
    f.connection(slug, 'plaid', 'connected', bankEnvironment);
    f.row(slug + '-transaction', slug, POSTED, amount);
    f.coverage(slug, POSTED, POSTED);
    f.run('UPDATE fin_transactions SET source_feed=? WHERE account_slug=?', 'bank-feed:' + slug, slug);
  }
  f.run('UPDATE bank_feed_items SET last_synced_at=?', '2025-12-03T18:00:00Z');
  f.run('UPDATE fin_accounts SET label=? WHERE account_slug=?', 'Label mentions Plaid Sandbox', PRODUCTION);
  f.run('UPDATE fin_accounts SET label=? WHERE account_slug=?', 'Ordinary checking label', SANDBOX);
  return f;
}

function assertMixedInput(f) {
  assert.deepEqual(f.db.prepare(`SELECT b.environment,t.amount_minor FROM fin_transactions t
    JOIN bank_feed_items b ON b.tenant_id=t.tenant_id AND t.source_feed='bank-feed:'||b.item_ref
    ORDER BY b.environment`).all().map(row => [row.environment, row.amount_minor]),
    [['production', 12345], ['sandbox', 54321]], 'both tenant-and-Item-bound rows are stored before the read');
}

async function postedTotal(f, table) {
  const posted = table === 'txn' ? '' : ' AND pending=0 AND removed_at IS NULL AND superseded_by_id IS NULL';
  const sql = `SELECT SUM(amount_minor) AS amount FROM ${table} WHERE posted_on='${POSTED}'${posted}`;
  const count = f.calls.length;
  const result = await queryMoney(f.env, { sql, period_from: POSTED, period_to: POSTED }, { now: NOW });
  assert.ok(f.calls.slice(count).some(call => !call.startsWith('EXPLAIN') && call.includes(sql)),
    `the ${table} aggregate was submitted for execution`);
  assert.equal(result.rows.length, 1);
  return result;
}

test('production-key overview excludes a retained Sandbox account', async t => {
  const f = mixedBook(t);
  assertMixedInput(f);
  const result = await overviewMoney(f.env, { now: NOW });
  assert.ok(f.calls.some(sql => /EXISTS\(SELECT 1 FROM bank_feed_items/i.test(sql) && /AS connected/i.test(sql)),
    'the fixed account inventory reached its connection decision');
  assert.equal(result.accounts.find(a => a.account_slug === PRODUCTION)?.connected, true);
  assert.deepEqual(result.accounts.map(a => a.account_slug), [PRODUCTION]);
});

for (const table of ['txn', 'fin_transactions']) {
  test(`production-key ${table} aggregate excludes the retained Sandbox amount`, async t => {
    const f = mixedBook(t);
    assertMixedInput(f);
    assert.equal((await postedTotal(f, table)).rows[0].amount, 12345);
  });
}

test('explicit Sandbox configuration returns connected test data and the exact cutoff without production amounts', async t => {
  const f = mixedBook(t, 'sandbox');
  assertMixedInput(f);
  const overview = await overviewMoney(f.env, { now: NOW });
  assert.ok(f.calls.some(sql => /EXISTS\(SELECT 1 FROM bank_feed_items/i.test(sql) && /AS connected/i.test(sql)));
  assert.deepEqual(overview.accounts.map(a => a.account_slug), [SANDBOX]);
  const account = overview.accounts[0];
  assert.equal(account.connected, true);
  assert.equal(account.covered_to, POSTED);
  assert.ok(overview.coverage_text.includes(LABEL));
  for (const table of ['txn', 'fin_transactions']) {
    const result = await postedTotal(f, table);
    assert.equal(result.rows[0].amount, 54321);
    assert.equal(result.data_label, LABEL);
  }
});

test('Sandbox build markers and a Sandbox-like label leave a production-only book unchanged', async t => {
  const f = overviewFixture(t);
  Object.assign(f.env, { BANK_FEED_PROVIDER: 'plaid', BANK_FEED_ENV: 'production', TEST: '1' });
  f.account(PRODUCTION, 'live');
  f.connection(PRODUCTION);
  f.row('recorded-production-transaction', PRODUCTION, POSTED, 12345);
  f.coverage(PRODUCTION, POSTED, POSTED);
  f.run('UPDATE fin_accounts SET label=? WHERE account_slug=?', 'Label mentions Plaid Sandbox', PRODUCTION);
  const overview = await overviewMoney(f.env, { now: NOW });
  assert.ok(f.calls.some(sql => /AS connected/i.test(sql)), 'account classification reached');
  assert.deepEqual(overview.accounts.map(a => [a.account_slug, a.connected]), [[PRODUCTION, true]]);
  assert.ok(!Object.hasOwn(overview, 'data_label'));
  for (const table of ['txn', 'fin_transactions']) {
    const result = await postedTotal(f, table);
    assert.equal(result.rows[0].amount, 12345);
    assert.ok(!Object.hasOwn(result, 'data_label'));
  }
});

test('production balance snapshots exclude retained Sandbox observations', async t => {
  const f = mixedBook(t);
  const stamp = '2025-12-03T18:00:00Z';
  for (const [slug, amount] of [[PRODUCTION, 123456], [SANDBOX, 654321]]) {
    f.run(`INSERT INTO fin_balance_snapshots(account_slug,as_of_date,current_minor,currency,source_feed,provenance,basis_state,recorded_at)
      VALUES (?,?,?,'USD',?,'feed','confirmed',?)`, slug, POSTED, amount, 'bank-feed:' + slug, stamp);
  }
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM fin_balance_snapshots').get().n, 2);
  const sql = 'SELECT account_slug,current_minor FROM fin_balance_snapshots ORDER BY account_slug';
  const result = await queryMoney(f.env, { sql }, { now: NOW });
  assert.ok(f.calls.some(call => !call.startsWith('EXPLAIN') && call.includes(sql)), 'dated balance decision reached');
  assert.deepEqual(result.rows.map(row => [row.account_slug, row.current_minor]), [[PRODUCTION, 123456]]);
});

test('product year coverage uses only retained production accounts', async t => {
  const f = mixedBook(t);
  assertMixedInput(f);
  const result = await queryMoney(f.env, { preset: 'year_coverage', year: 2025 }, { now: NOW });
  assert.ok(f.calls.some(sql => /feed_accounts AS MATERIALIZED/i.test(sql) && /year_counts AS/i.test(sql)),
    'year inventory and posted-month decision reached');
  assert.equal(result.observed_through, '2025-12-31');
  assert.deepEqual(result.rows.map(a => [a.account_slug, a.months[11].row_count]), [[PRODUCTION, 1]]);
});

test('a removed Sandbox Item keeps its retained history out of production', async t => {
  const f = mixedBook(t);
  f.run("UPDATE bank_feed_items SET status='removed',removed_at=? WHERE item_ref=?", '2025-12-04T18:00:00Z', SANDBOX);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM bank_feed_items WHERE environment='sandbox' AND removed_at IS NOT NULL").get().n, 1);
  assertMixedInput(f);
  assert.equal((await postedTotal(f, 'fin_transactions')).rows[0].amount, 12345);
});


test('a stored Sandbox connection alone reaches the overview and must be marked connected', async t => {
  const f = overviewFixture(t);
  Object.assign(f.env, { BANK_FEED_PROVIDER: 'plaid', BANK_FEED_ENV: 'sandbox' });
  f.account(SANDBOX, 'live');
  f.connection(SANDBOX, 'plaid', 'connected', 'sandbox');
  f.row('sandbox-posted-transaction', SANDBOX, POSTED, 54321);
  f.coverage(SANDBOX, POSTED, POSTED);
  f.run('UPDATE bank_feed_items SET last_synced_at=?', '2025-12-03T18:00:00Z');
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM bank_feed_items WHERE environment='sandbox' AND status='connected'").get().n, 1);
  const overview = await overviewMoney(f.env, { now: NOW });
  assert.ok(f.calls.some(sql => /EXISTS\(SELECT 1 FROM bank_feed_items/i.test(sql) && /AS connected/i.test(sql)),
    'the fixed inventory inspected the stored Item');
  assert.equal(overview.accounts[0].account_slug, SANDBOX);
  assert.equal(overview.accounts[0].connected, true);
  assert.equal(overview.accounts[0].covered_to, POSTED);
  assert.ok(overview.coverage_text.includes(LABEL));
});

test('an incomplete Sandbox answer renders the supported amount and test-data label in the existing five parts', async t => {
  const f = historyFixture(t);
  Object.assign(f.env, { BANK_FEED_PROVIDER: 'plaid', BANK_FEED_ENV: 'sandbox' });
  for (const [slug, environment, amount, mask] of [
    [PRODUCTION, 'production', 12345, '1111'], [SANDBOX, 'sandbox', 54321, '2222'],
  ]) {
    f.account(slug, { mask, mode: 'live' });
    f.connection(slug);
    f.row(`${slug}-purchase`, slug, amount);
    f.coverage(slug, '2026-10-01', '2026-10-15');
    f.run('UPDATE bank_feed_items SET environment=? WHERE item_ref=?', environment, slug);
    f.run("UPDATE fin_transactions SET source_feed='bank-feed:'||account_slug WHERE account_slug=?", slug);
  }
  const response = await withLedgerAnswer({ env: f.env, now: HISTORY_NOW,
    question: 'What were my expenses in October 2026?', grantScope: { all: true }, scopePrincipalKind: 'owner',
    callLLM: async () => assert.fail('The saved bank evidence must reach the owner reader directly.') },
  async () => assert.fail('The saved bank evidence must render without document fallback.'));
  const body = await response.json();
  assert.equal(body.data_label, LABEL);
  const answer = finalizeOwnerLedgerAnswer(body);
  const text = answerText(answer);
  assert.match(text, /^\$543\.21.*October/);
  assert.match(text, /Coverage:.*ending 2222.*test data \(Plaid Sandbox\)/);
  assert.match(text, /Missing or counted twice:.*unknown.*\nEstimates:.*\nHow to check:.*statements/);
  assert.doesNotMatch(text, /\$123\.45|ending 1111|Confidence:|\b\d+%/);
  assert.equal(answer.confidence.percent, 0, 'the compatibility reader assessment stays internal');
});

test('the Sandbox label survives compaction of oversized money evidence', () => {
  const compact = boundMoneyQueryReply({ data_label: LABEL, rows: [{ amount: 54321 }],
    evidence: { details: 'x'.repeat(300_000) } }, undefined, 16_000);
  assert.equal(compact.byte_limited, true);
  assert.equal(compact.evidence.detail_omitted, true);
  assert.equal(compact.data_label, LABEL);
  assert.deepEqual(compact.rows, [{ amount: 54321 }]);
});

test('posting and coverage provenance survive rebinding an account to a production Item', async t => {
  const f = mixedBook(t);
  f.run('UPDATE fin_transactions SET account_slug=? WHERE source_feed=?', PRODUCTION, 'bank-feed:' + SANDBOX);
  f.run('UPDATE fin_account_coverage SET source_feed=? WHERE account_slug=?', 'bank-feed:' + SANDBOX, PRODUCTION);
  f.run("UPDATE bank_feed_items SET status='removed',removed_at=? WHERE item_ref=?", '2025-12-04T18:00:00Z', SANDBOX);
  assertMixedInput(f);
  for (const table of ['txn', 'fin_transactions']) {
    assert.equal((await postedTotal(f, table)).rows[0].amount, 12345);
  }
  const qualified = await queryMoney(f.env, {
    sql: 'SELECT SUM(t.amount_minor) AS amount FROM "main"."fin_transactions" t',
  }, { now: NOW });
  assert.equal(qualified.rows[0].amount, 12345);
  const coverage = await queryMoney(f.env, { sql: 'SELECT account_slug,covered_to FROM main.fin_account_coverage' }, { now: NOW });
  assert.deepEqual(coverage.rows, []);
  const year = await queryMoney(f.env, { preset: 'year_coverage', year: 2025 }, { now: NOW });
  assert.deepEqual(year.rows.map(a => [a.account_slug, a.covered_to, a.months[11].row_count]), [[PRODUCTION, null, 1]]);
});
