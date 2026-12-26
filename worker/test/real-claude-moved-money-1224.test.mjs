// Found with a real Claude (REALCLAUDE82A-1224). The money left out came as
// whole cents only. The owner heard "$26,805,088", "$2,225.47" for $22,255.47
// and amounts a hundred times too big.
import test from 'node:test';
import assert from 'node:assert/strict';
import { moneyMovementExclusions } from '../src/lib/money-query-exclusions.js';
import { moneyGuideFor } from '../src/lib/money-query-contract.js';
import { handleMcp } from '../src/lib/mcp-endpoint.js';
import { overviewMoney } from '../src/lib/money-overview.js';
import { queryMoney } from '../src/lib/money-query.js';
import { book, FROM, TO } from './helpers/moneyscope-fixture.mjs';

const period = { from: '2026-10-01', to: '2026-10-31' };
const row = (id, direction, cents, kind, currency = 'USD', day = '2026-10-05') => [
  { id, txn_uid: 'uid-' + id, account_slug: direction === 'inflow' ? 'to' : 'from', account: '1234', posted_on: day, direction, currency, amount_minor: cents, description: 'fixture' },
  { id, money_kind: kind }];
const excluded = (...list) => moneyMovementExclusions({ snapshot: { rows: list.map(([r]) => r) }, decisions: list.map(([, d]) => d), period });

test('the money left out is said in dollars, once for each movement', () => {
  const out = excluded(row(1, 'outflow', 2204067, 'card_payment'), row(2, 'inflow', 2204067, 'card_payment'),
    row(3, 'outflow', 200000, 'own_transfer'), row(4, 'inflow', 200000, 'own_transfer'), row(5, 'outflow', 999, 'ordinary'));
  assert.equal(out.in_dollars, 'Not in income or spending: $2,000.00 moved between own accounts; $22,040.67 in card payments.');
  assert.deepEqual(out.amounts.map(a => [a.money_kind, a.direction, a.amount, a.amount_minor]), [
    ['card_payment', 'outflow', '$22,040.67', 2204067], ['card_payment', 'inflow', '$22,040.67', 2204067],
    ['own_transfer', 'outflow', '$2,000.00', 200000], ['own_transfer', 'inflow', '$2,000.00', 200000]]);
  assert.deepEqual(out.rows.map(r => r.amount), out.rows.map(r => ({ 2204067: '$22,040.67', 200000: '$2,000.00' })[r.amount_minor]));
});

test('a movement with one side on record is said whole, and currencies stay apart', () => {
  const out = excluded(row(1, 'outflow', 50000, 'own_transfer'), row(2, 'outflow', 70000, 'own_transfer'), row(3, 'inflow', 70000, 'own_transfer'),
    row(4, 'inflow', 1200000, 'loan_proceeds'), row(5, 'outflow', 5000, 'card_payment', 'JPY'));
  assert.equal(out.in_dollars, 'Not in income or spending: $1,200.00 moved between own accounts; $12,000.00 of borrowed money; JPY 5,000 in card payments.');
});

test('the summary carries that line', async t => {
  const f = book(t);
  const spent = await queryMoney(f.env, { preset: 'summary', measure: 'spent', period_from: FROM, period_to: TO, account_slugs: ['operating', 'card'], include_coverage: true });
  assert.equal(spent.excluded_movements.in_dollars, "Not in income or spending: $850.00 moved between own accounts; $150.00 in card payments." +
    " Still counted, but may be the owner's own move or card payment: $120.00 in income; $70.00 in spending.");
});

test('different one-sided transfers cannot be collapsed into the larger side', () => {
  const out = excluded(row(1, 'outflow', 50000, 'own_transfer'), row(2, 'inflow', 70000, 'own_transfer'));
  assert.equal(out.row_count, 2);
  assert.match(out.in_dollars, /\$500\.00 out/);
  assert.match(out.in_dollars, /\$700\.00 in/);
});

// INCOMEW-1224: "Not in income or spending: $600.00 in card payments" stood beside
// a spending total that held that $600.00, because only the card's side was proved.
test('a half that is still counted is named, with its amount and side', () => {
  const list = [row(1, 'inflow', 60000, 'card_payment'), row(2, 'outflow', 60000, 'ordinary'), row(3, 'inflow', 20000, 'ordinary'), row(4, 'outflow', 999, 'ordinary')];
  list[1][1].estimate_reason = 'possible_card_payment_descriptor_counted';
  list[2][1].estimate_reason = 'possible_own_transfer_counted';
  assert.equal(excluded(...list).in_dollars, "Not in income or spending: $600.00 in card payments." +
    " Still counted, but may be the owner's own move or card payment: $600.00 in spending; $200.00 in income.");
});

const september = { period_from: '2026-09-01', period_to: '2026-09-30', account_slugs: ['operating', 'card'] };
const summary = { preset: 'summary', ...september };
function deposit(f, day = '2026-09-17') {
  f.row('from-home', 'personal', 20000, { day: '2026-09-15', direction: 'outflow', payee: 'Personal move', memo: 'Outgoing' });
  f.row('to-shop', 'operating', 20000, { day, payee: 'Business move', memo: 'Incoming' });
  f.row('sale-one', 'operating', 100000, { day, payee: 'Outside buyer', memo: 'Invoice receipt', category: 'SALES' });
}

test('income keeps the unproved $200 and gives its risk beside the total with or without coverage', async t => {
  const f = book(t);
  deposit(f);
  for (const include_coverage of [true, false]) {
    const answer = await queryMoney(f.env, { ...summary, measure: 'received', include_coverage });
    assert.deepEqual(answer.rows.map(row => row.cents), [120000]);
    assert.deepEqual(answer.period, { from: september.period_from, to: september.period_to });
    assert.ok(answer.confidence.percent < 90);
    assert.deepEqual(answer.possible_overstatement, ['Income may be $200.00 too high because you may have moved this money between your accounts.']);
    if (include_coverage) assert.equal(answer.excluded_movements.row_count, 1, 'the proved transfer alone stays out');
  }
});

test('an outflow before the period can explain just one of two credits, even without exclusions', async t => {
  const f = book(t);
  deposit(f);
  f.row('other-sale', 'operating', 20000, { day: '2026-09-16', payee: 'Outside buyer', memo: 'Invoice receipt', category: 'SALES' });
  const answer = await queryMoney(f.env, { ...summary, period_from: '2026-09-16', measure: 'received', include_coverage: true });
  assert.deepEqual(answer.rows.map(row => row.cents), [140000]);
  assert.equal(answer.excluded_movements, undefined);
  assert.match(answer.possible_overstatement?.[0] || '', /Income may be \$200\.00 too high/);
});

test('an unrelated same price four days away supplies no transfer warning', async t => {
  const f = book(t);
  deposit(f, '2026-09-19');
  const answer = await queryMoney(f.env, { ...summary, measure: 'received' });
  assert.deepEqual(answer.rows.map(row => row.cents), [120000]);
  assert.equal(answer.possible_overstatement, undefined);
});

function cardBill(f) {
  f.row('buy', 'card', 80000, { day: '2026-09-05', direction: 'outflow', payee: 'Outside shop', memo: 'Supplies', category: 'OFFICE_SUPPLIES' });
  f.row('bill', 'operating', 80000, { day: '2026-09-21', direction: 'outflow', payee: 'Bill service', memo: 'Card online payment' });
  f.row('on-card', 'card', 80000, { day: '2026-09-22', memo: 'Payment thank you' });
}

test('a possible card payment stays in spending once and says what may repeat the purchases', async t => {
  const f = book(t);
  cardBill(f);
  for (const include_coverage of [false, true]) {
    const answer = await queryMoney(f.env, { ...summary, measure: 'spent', include_coverage });
    assert.deepEqual(answer.rows.map(row => row.cents), [160000]);
    assert.ok(answer.confidence.percent < 90);
    assert.deepEqual(answer.possible_overstatement, ['Spending may be $800.00 too high because the total may count both a card bill and what you bought.']);
  }
});

test('a proved card bill leaves just the purchases and no overstatement', async t => {
  const f = book(t);
  cardBill(f);
  f.run("UPDATE fin_transactions SET description='Credit card online payment',payee='Synthetic Card',category='LOAN_PAYMENTS_CREDIT_CARD_PAYMENT' WHERE txn_uid='bill'");
  const answer = await queryMoney(f.env, { ...summary, measure: 'spent', include_coverage: true });
  assert.deepEqual(answer.rows.map(row => row.cents), [80000]);
  assert.equal(answer.excluded_movements.rows.filter(r => r.money_kind === 'card_payment').length, 2);
  assert.equal(answer.possible_overstatement, undefined);
});

test('SQL keeps the warning on the matching month, account or payee and off a filtered sale', async t => {
  const f = book(t);
  deposit(f);
  cardBill(f);
  f.row('elsewhere', 'other-bank', 90000, { day: '2026-09-17', memo: 'Transfer' });
  for (const [dimension, by, income, bill] of [
    ['substr(posted_on,1,7)', 'month', '2026-09', '2026-09'],
    ['account_slug', 'account_slug', 'operating', 'operating'],
    ['payee', 'payee', 'Business move', 'Bill service'],
  ]) {
    const sql = `SELECT ${dimension} AS ${by},currency,SUM(income_minor) AS got,SUM(expense_minor) AS paid FROM txn
      WHERE posted_on BETWEEN '2026-09-01' AND '${by === 'account_slug' ? '2026-09-30' : '2026-10-31'}' GROUP BY 1,2 ORDER BY 1`;
    const answer = await queryMoney(f.env, { sql, account_slugs: september.account_slugs });
    assert.ok(answer.rows.some(r => r[by] === income && r.got > 0));
    assert.ok(answer.rows.some(r => r[by] === bill && r.paid > 0));
    for (const [i, row] of answer.rows.entries()) {
      const note = answer.possible_overstatement?.[i] || '';
      assert.equal(/income may be \$200\.00 too high/i.test(note), row[by] === income, by);
      assert.equal(/spending may be \$800\.00 too high/i.test(note), row[by] === bill, by);
      assert.doesNotMatch(note, /\$900|confidence|%/i);
      assert.deepEqual(Object.keys(row), [by, 'currency', 'got', 'paid']);
    }
  }
  // October adds a separate $120 credit and $70 debit marked as transfers.
  const both = await queryMoney(f.env, { account_slugs: september.account_slugs, sql:
    "SELECT account_slug,SUM(income_minor) got,SUM(expense_minor) paid FROM txn WHERE posted_on BETWEEN '2026-09-01' AND '2026-10-31' GROUP BY account_slug" });
  const account = both.rows.findIndex(r => r.account_slug === 'operating');
  assert.equal(both.rows[account].got, 232000);
  assert.equal(both.rows[account].paid, 117000);
  assert.match(both.possible_overstatement[account], /Income may be \$320\.00 too high.*Spending may be \$870\.00 too high/);
  const sql = "SELECT SUM(income_minor) sales FROM txn WHERE payee='Outside buyer'";
  const answer = await queryMoney(f.env, { ...september, sql });
  assert.deepEqual(answer.rows.map(row => row.sales), [100000]);
  assert.equal(answer.possible_overstatement, undefined);
});

test('the chat puts the dollars before the risk, in both copies', async t => {
  const f = book(t);
  deposit(f);
  const url = new URL('https://fixture.invalid/mcp');
  for (const args of [{ ...summary, measure: 'received' }, { ...september, sql: 'SELECT currency,SUM(income_minor) AS total FROM txn GROUP BY currency' }]) {
    const message = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'brain_money_query', arguments: args } };
    const response = await handleMcp(f.env, new Request(url, { method: 'POST', body: JSON.stringify(message) }), url,
      { grant: { profile: 'librarian' }, transport: { message, modern: true } });
    const { structuredContent, content } = (await response.json()).result;
    assert.deepEqual(structuredContent, JSON.parse(content[0].text));
    assert.match(structuredContent.in_dollars.rows[0], /^\$1,200\.00.*Income may be \$200\.00 too high/);
    assert.doesNotMatch(structuredContent.in_dollars.rows[0], /confidence|%/i);
  }
});

test('the overview ties each possible amount to its own month and currency', async t => {
  const f = book(t);
  deposit(f);
  cardBill(f);
  const answer = await overviewMoney(f.env, { forChat: true });
  assert.match(answer.in_dollars.months['2026-09'], /income \$1,200\.00, spending \$1,800\.00/);
  assert.match(answer.in_dollars.months['2026-09'], /income may be \$200\.00 too high/i);
  assert.match(answer.in_dollars.months['2026-09'], /spending may be \$1,000\.00 too high.*\$200\.00.*\$800\.00/i);
  assert.doesNotMatch(answer.in_dollars.months['2026-10'], /\$800\.00 too high/);
});

test('payment notes follow the page, account filter, date and currency even with repeated amounts', async t => {
  const f = book(t);
  f.account('eu', { mode: 'manual', entity: 'business', currency: 'EUR', mask: '5432' });
  f.row('usd', 'operating', 12345, { day: '2026-09-14', direction: 'outflow', memo: 'Card online payment' });
  f.row('eur', 'eu', 65430, { day: '2026-09-14', direction: 'outflow', memo: 'Card online payment', currency: 'EUR' });
  f.row('outside', 'eu', 99999, { day: '2026-10-14', direction: 'outflow', memo: 'Card online payment', currency: 'EUR' });
  const sql = `SELECT t.currency,COALESCE(SUM(t.expense_minor),0) AS spent FROM txn AS t
    WHERE posted_on BETWEEN '2026-09-01' AND '2026-09-30' AND t.account_slug IN ('operating','eu')
    GROUP BY t.currency ORDER BY t.currency`;
  for (const offset of [0, 1]) {
    const result = await queryMoney(f.env, { sql, max_rows: 1, offset });
    assert.deepEqual(result.rows.map(r => r.spent), [offset ? 12345 : 65430]);
    assert.equal(result.possible_overstatement.length, 1);
    assert.match(result.possible_overstatement[0], offset ? /\$123\.45 too high/ : /EUR 654\.30 too high/);
  }
  const filtered = await queryMoney(f.env, { sql: "SELECT SUM(expense_minor) FILTER (WHERE currency='EUR') AS cents FROM txn", ...september });
  assert.deepEqual(filtered.rows.map(r => r.cents), [null]);
  assert.equal(filtered.possible_overstatement, undefined, 'a filtered measure cannot borrow all rows');
});

test('the account, payer and vendor recipes in the guide show the risk on their own row', async t => {
  const f = book(t);
  deposit(f);
  cardBill(f);
  const examples = moneyGuideFor({ section: 'examples', now: Date.now() }).split('\n');
  const recipes = examples.filter(s => s.startsWith('SELECT ') && (s.includes('FROM coverage c LEFT JOIN txn t') || s.includes('WHERE place<=10')));
  assert.equal(recipes.length, 3);
  for (const sql of recipes) {
    const answer = await queryMoney(f.env, { sql, account_slugs: september.account_slugs });
    assert.ok(answer.rows.length > 0);
    const lines = answer.possible_overstatement?.filter(Boolean).join(' ') || '';
    if (sql.includes('SUM(t.income_minor)') || sql.includes('SUM(income_minor)')) assert.match(lines, /Income may be \$200\.00 too high/);
    if (sql.includes('SUM(t.expense_minor)') || sql.includes('SUM(expense_minor)')) assert.match(lines, /Spending may be \$800\.00 too high/);
    assert.ok(answer.rows.every(row => !Object.keys(row).some(name => name.startsWith('mq_'))));
  }
});

test('direct posting lists keep the warning with its row and tell the risk of their total', async t => {
  const f = book(t);
  deposit(f);
  const url = new URL('https://fixture.invalid/mcp');
  const args = { ...september, sql: 'SELECT txn_uid,currency,income_minor FROM txn WHERE income_minor>0 ORDER BY income_minor' };
  const message = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'brain_money_query', arguments: args } };
  const response = await handleMcp(f.env, new Request(url, { method: 'POST', body: JSON.stringify(message) }), url,
    { grant: { profile: 'librarian' }, transport: { message, modern: true } });
  const { structuredContent: answer } = (await response.json()).result;
  assert.deepEqual(answer.rows.map(r => r.income_minor), [20000, 100000]);
  assert.match(answer.in_dollars.rows[0], /^\$200\.00.*Income may be \$200\.00 too high/);
  assert.doesNotMatch(answer.in_dollars.rows[1], /too high/);
  assert.match(answer.in_dollars.totals[0], /^\$1,200\.00.*Income may be \$200\.00 too high/);
});

test('the exclusion list agrees with the summary and cannot price unrelated credits in a filtered total', async t => {
  const f = book(t);
  deposit(f);
  const answer = await queryMoney(f.env, { ...summary, period_from: FROM, period_to: TO, measure: 'received', include_coverage: true });
  assert.deepEqual(answer.rows.map(row => row.cents), [232000]);
  assert.match(answer.possible_overstatement[0], /Income may be \$320\.00 too high/);
  assert.match(answer.excluded_movements.in_dollars, /\$320\.00 in income/);
  const filtered = await f.ask('SUM(income_minor) AS got', "account_slug='operating' AND payee='Outside customer'");
  assert.equal(filtered.rows[0].got, 100000);
  assert.equal(filtered.possible_overstatement, undefined);
  assert.doesNotMatch(filtered.evidence.excluded_movements.in_dollars, /Still counted/);
});

test('each business and the guide spending sum with interest keep the price of the doubt', async t => {
  const f = book(t);
  deposit(f);
  cardBill(f);
  const basics = moneyGuideFor({ section: 'basics', now: Date.now() });
  const [, sql] = /By business: [^\n]*?: (SELECT [^;\n]*);/.exec(basics);
  const answer = await queryMoney(f.env, { ...september, sql });
  assert.deepEqual(answer.rows.map(r => [r.income_minor, r.expense_minor]), [[120000, 160000]]);
  assert.match(answer.possible_overstatement?.[0] || '', /Income may be \$200\.00 too high.*Spending may be \$800\.00 too high/);
  const spent = await f.ask('SUM(expense_minor + interest_expense_minor) AS expense_minor', "account_slug IN ('operating','card') AND posted_on<'2026-10-01'");
  assert.equal(spent.rows[0].expense_minor, 160000);
  assert.match(spent.possible_overstatement?.[0] || '', /Spending may be \$800\.00 too high/);
});

test('a conditional SQL total prices just the included postings', async t => {
  const f = book(t);
  deposit(f);
  cardBill(f);
  const due = await f.ask("SUM(expense_minor) FILTER (WHERE payee = 'Bill service') AS due");
  assert.equal(due.rows[0].due, 80000);
  assert.match(due.possible_overstatement?.[0] || '', /Spending may be \$800\.00 too high/);
  const paid = await f.ask("SUM(CASE WHEN posted_on BETWEEN '2026-09-01' AND '2026-09-30' THEN income_minor ELSE 0 END) AS paid");
  assert.equal(paid.rows[0].paid, 120000);
  assert.match(paid.possible_overstatement?.[0] || '', /Income may be \$200\.00 too high/);
  const goods = await f.ask("SUM(expense_minor) FILTER (WHERE payee = 'Outside shop') AS purchases");
  assert.equal(goods.rows[0].purchases, 80000);
  assert.equal(goods.possible_overstatement, undefined);
  assert.doesNotMatch(goods.evidence.excluded_movements.in_dollars, /Still counted/);
});

test('an unavailable optional posting list cannot stop a readable SQL total', async t => {
  const f = book(t);
  deposit(f);
  const prepare = f.env.DB.prepare;
  let tried = 0;
  f.env.DB.prepare = sql => {
    if (sql.includes('AS mq_move_ids')) {
      tried++;
      throw new Error('string or blob too big');
    }
    return prepare(sql);
  };
  const answer = await queryMoney(f.env, { ...september, sql: 'SELECT SUM(income_minor) AS got FROM txn' });
  assert.equal(tried, 1);
  assert.deepEqual(answer.rows?.map(r => r.got), [120000]);
  assert.ok(answer.confidence.percent < 90);
  assert.equal(answer.possible_overstatement, undefined);
});

test('a small possible move beside a large sale still lowers the internal score', async t => {
  const f = book(t);
  deposit(f);
  f.run("UPDATE fin_transactions SET amount_minor=1 WHERE txn_uid IN ('from-home','to-shop')");
  f.run("UPDATE fin_transactions SET amount_minor=100000000 WHERE txn_uid='sale-one'");
  for (const args of [{ ...summary, measure: 'received' }, { ...september, sql:
    "SELECT currency,SUM(income_minor) AS got FROM txn WHERE posted_on BETWEEN '2026-09-01' AND '2026-09-30' AND income_minor>0 GROUP BY currency" }]) {
    const result = await queryMoney(f.env, args);
    assert.deepEqual(result.rows.map(r => r.cents ?? r.got), [100000001]);
    assert.match(result.possible_overstatement?.[0] || '', /Income may be \$0\.01 too high/);
    assert.ok(result.confidence.percent < 90);
  }
});

for (const same of [false, true]) test('a shared account suffix cannot settle two income references, same reference=' + same, async t => {
  const { fixture } = await import('./helpers/clean-money-fixture.mjs');
  const f = fixture(t);
  const now = () => Date.parse('2026-10-01T18:00:00Z');
  f.account('statement', { mode: 'manual', mask: '1101' });
  f.account('checking', { mask: '1101' });
  f.account('savings', { kind: 'savings', mask: '2202' });
  f.link('statement', 'checking');
  f.coverage('checking', '2026-09-02', '2026-09-30');
  const day = '2026-09-02';
  f.row('paper', 'statement', 20000, { day, payee: 'ACH CREDIT HARBOR SUPPLY 1101 CONF 7QX2' });
  f.row('bank', 'checking', 20000, { day, payee: 'Harbor Supply', memo: 'Credit 1101 Conf ' + (same ? '7QX2' : '9AB4') });
  f.row('other', 'savings', 20000, { day: '2026-09-03', direction: 'outflow', payee: 'Outgoing' });
  f.run("UPDATE fin_transactions SET provenance='extracted',source_doc_uid='synthetic-file' WHERE txn_uid='paper'");
  f.run("UPDATE fin_transactions SET provenance='feed',source_feed='fixture',source_provider='simplefin',external_id=txn_uid WHERE txn_uid='bank'");
  const answer = await queryMoney(f.env, { preset: 'summary', measure: 'received',
    period_from: '2026-09-01', period_to: '2026-09-30', include_coverage: true }, { now });
  assert.ok(f.calls.some(sql => sql.includes('mq_import_copies')), 'linked file comparison ran');
  assert.deepEqual(answer.rows.map(r => r.cents), [same ? 20000 : 40000]);
  assert.match(answer.possible_overstatement?.[0] || '', /Income may be \$200\.00 too high/);
  assert.ok(answer.confidence.percent < 90);
  const total = await queryMoney(f.env, { sql: "SELECT SUM(income_minor) AS cents FROM txn WHERE posted_on BETWEEN '2026-09-01' AND '2026-09-30'" }, { now });
  assert.equal(total.rows[0].cents, answer.rows[0].cents);
  assert.deepEqual(total.possible_overstatement, answer.possible_overstatement);
  const { readEffectiveAccounts, readEffectiveTransactions } = await import('../src/lib/ledger-reader.js');
  const ledger = await readEffectiveTransactions(f.env, await readEffectiveAccounts(f.env),
    { from: '2026-09-01', to: '2026-09-30' });
  const credits = ledger.filter(row => row.direction === 'inflow');
  assert.equal(credits.length, same ? 1 : 2);
  assert.equal(credits.reduce((n, row) => n + row.amount_minor, 0), answer.rows[0].cents);
});
