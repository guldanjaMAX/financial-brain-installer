import test from 'node:test';
import assert from 'node:assert/strict';
import { book, NOW } from './helpers/balances-high-fixture.mjs';
import { SURFACES } from './helpers/money-surfaces.mjs';
import { queryMoney } from '../src/lib/money-query.js';
import { MONEY_ANSWER_INSTRUCTIONS } from '../src/lib/money-query-contract.js';

const month = { period_from: '2026-10-01', period_to: '2026-10-31' };
const args = { preset: 'summary', measure: 'received', ...month };
const label = 'possible income, not counted';
function fixture(t) {
  const f = book(t);
  t.mock.method(Date, 'now', () => NOW);
  for (const [slug, mask, kind] of [['cash','1111','checking'], ['save','2222','savings']]) {
    f.account(slug, { mask, kind });
    f.connection(slug);
    f.coverage(slug);
  }
  f.row('cash', 5011, { direction: 'inflow', memo: 'Invoice payment', category: 'INCOME', payee: 'Shop' });
  f.deposit = (cents, day = '2026-10-10') => f.row('cash', cents, { day, direction: 'inflow',
    memo: 'Transfer from savings 2222', category: 'TRANSFER_IN_ACCOUNT_TRANSFER' });
  f.ask = (more = {}) => queryMoney(f.env, { ...args, ...more });
  return f;
}

test('three ways to ask give one name and one question beside the same posted amount', async t => {
  const f = fixture(t);
  f.deposit(15001);
  f.deposit(25002, '2026-10-12');
  const sql = "SELECT SUM(income_minor) AS cents FROM txn WHERE posted_on BETWEEN '2026-10-01' AND '2026-10-31'";
  for (const [where, call] of SURFACES) {
    for (const body of [args, { ...args, include_coverage: true }, { sql, ...month }]) {
      const { payload: p } = await call(f.env, 'brain_money_query', body);
      assert.equal(p.rows[0].cents, 5011, where);
      assert.equal(p.possible_income?.length, 1);
      const [line] = p.possible_income;
      assert.equal(line.label, label);
      assert.equal(line.amount_minor, 40003);
      assert.equal(line.amount, '$400.03');
      assert.equal(line.count, 2);
      assert.deepEqual(line.dates, ['2026-10-10', '2026-10-12']);
      assert.ok(p.confidence.percent < 90);
    }
  }
  assert.match(MONEY_ANSWER_INSTRUCTIONS, /possible income, not counted/);
  assert.match(MONEY_ANSWER_INSTRUCTIONS, /ask once.*Is this income\?/i);
  assert.match(MONEY_ANSWER_INSTRUCTIONS, /owner_money_notes/);
  const deposits = await f.ask({ measure: 'deposits' });
  assert.equal(deposits.rows[0].cents, 45014);
  assert.equal(deposits.rows[0].deposit_count, 3);
});

test('one withdrawal can cover just one credit, including across a month or account filter', async t => {
  const f = fixture(t);
  f.deposit(8401, '2026-10-01');
  f.row('save', 8401, { day: '2026-09-29', memo: 'Transfer to checking 1111', category: 'TRANSFER_OUT_ACCOUNT_TRANSFER' });
  const one = await f.ask({ account_slugs: ['cash'] });
  assert.equal(one.rows[0].cents, 5011);
  assert.equal(one.possible_income, undefined);
  f.deposit(8401, '2026-10-02');
  f.deposit(8402, '2026-10-06');
  f.row('save', 8402, { day: '2026-10-02' });
  f.row('save', 8401, { pending: 1, day: '2026-10-02' });
  f.row('cash', 8402, { day: '2026-10-06' });
  const two = await f.ask({ account_slugs: ['cash'] });
  assert.equal(two.rows[0].cents, 5011);
  assert.equal(two.possible_income[0].amount_minor, 16803);
  assert.equal(two.possible_income[0].count, 2);
  assert.deepEqual(two.possible_income[0].dates, ['2026-10-02', '2026-10-06']);
  const other = await f.ask({ measure: 'deposits', account_slugs: ['save'] });
  assert.equal(other.period.to, month.period_to);
  assert.equal(other.possible_income, undefined);
});

for (const problem of ['short', 'missing', 'unassigned']) test(problem + ' account history cannot rule out a move', async t => {
  const f = fixture(t);
  f.deposit(3199);
  if (problem === 'short') f.run("UPDATE fin_account_coverage SET covered_from='2026-10-09' WHERE account_slug='save'");
  if (problem === 'unassigned') {
    f.connection('more');
    f.run("UPDATE plaid_account_entity_assignments SET entity_slug=NULL,assigned_at=NULL WHERE item_ref='more'");
  }
  const result = await f.ask(problem === 'missing' ? { account_slugs: ['cash','missing'] } : { account_slugs: ['cash'] });
  assert.equal(result.rows[0].cents, 5011);
  assert.equal(result.possible_income[0].amount_minor, 3199);
  assert.equal(result.possible_income[0].label, 'could not check');
  assert.doesNotMatch(JSON.stringify(result.possible_income), /income/i);
  assert.ok(result.confidence.percent < 90);
  const detail = await queryMoney(f.env, { ...month, account_slugs:problem === 'missing' ? ['cash','missing'] : ['cash'],
    sql:'SELECT id,income_minor,amount_minor FROM txn ORDER BY id' });
  assert.equal(detail.row_count, 2);
  assert.equal(detail.possible_income[0].label, 'could not check');
});

test('a transfer already counted as a receipt cannot be listed as left out', async t => {
  const f = fixture(t);
  f.row('cash', 3112, { direction: 'inflow', memo: 'Incoming transfer', category: 'TRANSFER' });
  const result = await f.ask();
  assert.equal(result.rows[0].cents, 8123);
  assert.equal(result.possible_income, undefined);
});

test('the bank transfer code alone can be left out, and another currency cannot explain it', async t => {
  const f = fixture(t);
  f.row('cash', 128450, { direction: 'inflow', memo: 'ACH CREDIT', category: 'TRANSFER_IN_ACCOUNT_TRANSFER' });
  f.run("UPDATE fin_transactions SET source_provider='plaid',source_feed='bank-feed:cash',external_id=txn_uid,provenance='feed' WHERE amount_minor=128450");
  f.account('other', { currency: 'CAD', mask: '3333' });
  f.coverage('other');
  f.row('other', 128450, { currency: 'CAD' });
  const result = await f.ask({ include_coverage: true });
  assert.equal(result.rows[0].cents, 5011);
  assert.equal(result.possible_income[0].amount, '$1,284.50');
  assert.equal(result.possible_income[0].label, label);
  assert.equal(result.excluded_movements.amounts[0].amount_minor, 128450);
  assert.doesNotMatch(result.excluded_movements.in_dollars, /moved between own accounts/);
  const deposits = await f.ask({ measure: 'deposits' });
  assert.equal(deposits.rows[0].cents, 133461);
  assert.doesNotMatch(deposits.deposit_parts.join(' '), /moved in from the owner's own/);
});

test('a missing withdrawal next to a real pair stays on the list, without changing either old total', async t => {
  const f = fixture(t);
  f.deposit(8210, '2026-10-12');
  f.row('save', 8210, { day: '2026-10-12', memo: 'Transfer to checking 1111', category: 'TRANSFER_OUT_ACCOUNT_TRANSFER' });
  f.deposit(8220, '2026-10-17');
  const answer = await f.ask();
  assert.equal(answer.rows[0].cents, 5011);
  assert.deepEqual(answer.possible_income.map(line => [line.amount_minor, line.count]), [[8220, 1]]);
  const spent = await f.ask({ measure: 'spent' });
  assert.deepEqual(spent.rows, []);
  assert.equal(spent.possible_income, undefined);
});

test('the existing saved note comes back with the deposit and never changes the bank figure', async t => {
  const f = fixture(t);
  f.deposit(9021);
  const before = await f.ask();
  assert.equal(before.possible_income[0].amount_minor, 9021);
  assert.equal(before.owner_money_notes, undefined);
  const note = 'The $90.21 deposit on 2026-10-10 from the shop is income.';
  f.run(`INSERT INTO install_state(id,client_slug,product_version,schema_version,gate_version,installed_at,ring)
    VALUES (1,'fixture','0.0.0-test',48,0,?,'test')`, new Date(NOW).toISOString());
  f.run(`INSERT INTO documents(doc_uid,source,source_id,title,document_date,date_source,date_reliable,
    ingested_at,content_hash,text_source,text_reliable,meta)
    VALUES ('owner-notes:one','owner-notes','one','Deposit',?,'document',1,?,?,'native',1,'{}')`, NOW, NOW, '1'.repeat(64));
  f.run(`INSERT INTO chunks(chunk_uid,doc_uid,chunk_ix,text,source,title,document_date)
    VALUES ('one','owner-notes:one',0,?,'owner-notes','Deposit',?)`, note, NOW);
  const after = await f.ask();
  assert.equal(after.owner_money_notes[0].note, note);
  assert.equal(after.owner_money_notes[0].names_this_period, true);
  assert.deepEqual(after.possible_income, before.possible_income);
  assert.deepEqual(after.rows, before.rows);
});

test('a transfer can be the only deposit and the old empty income table stays empty', async t => {
  const f = fixture(t);
  f.deposit(9104, '2026-10-21');
  const a = await f.ask({ period_from:'2026-10-20' });
  assert.deepEqual(a.rows, []);
  assert.equal(a.possible_income[0].amount, '$91.04');
  assert.equal(a.possible_income[0].label, label);
});

test('a named account keeps the same label in a summary and a list', async t => {
  const f = fixture(t);
  f.deposit(9100, '2026-10-08');
  const a = await f.ask({ account_slugs:['cash'] });
  const b = await queryMoney(f.env, { ...month, account_slugs:['cash'], sql:'SELECT id,income_minor,amount_minor FROM txn ORDER BY id' });
  assert.equal(b.row_count, 2);
  assert.equal(a.possible_income[0].label, label);
  assert.deepEqual(b.possible_income, a.possible_income);
});
