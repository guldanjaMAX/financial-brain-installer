// Found with a real Claude (REALCLAUDE82A-1224). Payments that are in the
// spending total were listed as "left_out" because only the name of the doubt
// was read. The owner then heard that rent, tax and preschool were left out.
import test from 'node:test';
import assert from 'node:assert/strict';
import { queryMoney } from '../src/lib/money-query.js';
import { overviewFixture } from './helpers/money-overview-fixture.mjs';

const NOW = Date.parse('2026-11-13T15:00:00Z'), PERIOD = { period_from: '2026-10-01', period_to: '2026-10-31' };
function book(t) {
  t.mock.method(Date, 'now', () => NOW);
  const f = overviewFixture(t);
  f.account('operating');
  f.run("UPDATE fin_entities SET kind='business'");
  f.coverage('operating', '2026-10-01', '2026-11-13');
  const add = (id, cents, direction, description) => f.row(id, 'operating', '2026-10-12', cents, direction, { description });
  const doubts = async measure => {
    const result = await queryMoney(f.env, { preset: 'summary', measure, ...PERIOD }, { now: () => NOW });
    const list = result.confidence.gaps.find(gap => gap.code === 'estimated_membership')?.reasons ?? [];
    return { result, list, of: reason => list.filter(entry => entry.reason === reason).map(entry => [entry.treatment, entry.rows, entry.inflow_minor, entry.outflow_minor]) };
  };
  return { ...f, add, doubts };
}

test('a doubtful payment that is in the total is called counted', async t => {
  const f = book(t);
  f.add('unknown', 120000, 'outflow', 'ACH DEBIT');
  const { result, of } = await f.doubts('spent');
  assert.deepEqual(result.rows.map(row => row.cents), [120000], 'it is in the total');
  assert.deepEqual(of('rail_only_counterparty_unrecorded'), [['counted', 1, 0, 120000]]);
});

test('a doubtful payment that is not in the total stays called left out', async t => {
  const f = book(t);
  f.add('draw', 30000, 'outflow', 'OWNER DRAW');
  const { result, list } = await f.doubts('spent');
  assert.deepEqual(result.rows, [], 'it is not in the total');
  assert.deepEqual(list.map(entry => [entry.treatment, entry.outflow_minor]), [['left_out', 30000]]);
});

test('one doubt with both sorts of payments gives each sort its own dollars', async t => {
  const f = book(t);
  f.add('credit', 5000, 'inflow', 'PROVISIONAL PAYMENT CUSTOMER');
  // The same doubt, but a refund is no income.
  f.add('refund', 7000, 'inflow', 'PROVISIONAL REFUND');
  const { result, list, of } = await f.doubts('received');
  assert.deepEqual(result.rows.map(row => row.cents), [5000]);
  assert.deepEqual(of('kind_not_proved'), [['counted', 1, 5000, 0], ['left_out', 1, 7000, 0]], JSON.stringify(list));
});

// The sentence of such a doubt only says that its dollars "keep their current treatment in the figure". A real Claude had
// to guess: it put a loan payment in the income, and it said the loan payment was left out of the spending that held it.
const about = (result, dollars) => {
  const lines = result.confidence.reasons;
  const i = lines.findIndex(line => line.startsWith(dollars + ' rests on'));
  assert.ok(i >= 0, 'found the estimate for ' + dollars);
  const placed = /^I (?:counted|left|subtracted) /.test(lines[i + 1]);
  const reasons = lines.slice(i, i + (placed ? 2 : 1));
  for (const line of reasons) assert.equal(result.confidence.reasons.filter(why => why === line).length, 1);
  return reasons;
};

test('a doubt that is partly counted says which dollars are counted and which are not', async t => {
  const f = book(t);
  f.add('unknown', 120000, 'outflow', 'ACH DEBIT');
  f.add('credit', 5000, 'inflow', 'PROVISIONAL PAYMENT CUSTOMER');
  f.add('refund', 7000, 'inflow', 'PROVISIONAL REFUND');
  for (const measure of ['received', 'spent']) {
    const { result } = await f.doubts(measure);
    assert.deepEqual(about(result, '$120.00 received'), [
      '$120.00 received rests on wording without a trusted money-type certificate. These estimated dollars keep their current treatment in the figure. Confirm these rows.',
      'I counted $50.00 received as income. I left $70.00 received out of both income and spending.']);
    // A plain payment that is simply counted needs no second sentence.
    assert.equal(about(result, '$1,200.00 paid').length, 1);
  }
});

test('a loan payment in doubt is counted in spending once, and its loan side is in neither', async t => {
  const f = book(t);
  f.account('truck', 'manual', 'card');
  f.run("UPDATE fin_accounts SET account_kind='loan',mask='9965' WHERE account_slug='truck'");
  f.coverage('truck', '2026-10-01', '2026-11-13');
  f.add('payment', 85000, 'outflow', 'MADE UP LENDER LOAN PAYMENT 9965');
  f.row('received', 'truck', '2026-10-12', 85000, 'inflow', { description: 'LOAN PAYMENT RECEIVED' });
  const { result } = await f.doubts('spent');
  assert.deepEqual(result.rows.map(row => row.cents), [85000], 'the payment is in the spending total');
  assert.equal(about(result, '$850.00 received and $850.00 paid')[1],
    'I counted $850.00 paid as spending. I left $850.00 received out of both income and spending.');
  // Asked about the paying account alone, only the counted side is there. It must not be called left out.
  const alone = await queryMoney(f.env, { sql: "SELECT SUM(expense_minor) AS cents FROM txn WHERE account_slug='operating' AND posted_on BETWEEN '2026-10-01' AND '2026-10-31'", ...PERIOD }, { now: () => NOW });
  assert.equal(alone.rows[0].cents, 85000);
  assert.equal(about(alone, '$850.00 paid')[1], 'I counted $850.00 paid as spending.');
});
