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
