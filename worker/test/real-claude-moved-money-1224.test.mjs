// Found with a real Claude (REALCLAUDE82A-1224). The money left out came as
// whole cents only. The owner heard "$26,805,088", "$2,225.47" for $22,255.47
// and amounts a hundred times too big.
import test from 'node:test';
import assert from 'node:assert/strict';
import { moneyMovementExclusions } from '../src/lib/money-query-exclusions.js';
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
