import test from 'node:test';
import assert from 'node:assert/strict';
import { book, NOW } from './helpers/balances-high-fixture.mjs';
import { SURFACES } from './helpers/money-surfaces.mjs';
import { queryMoney } from '../src/lib/money-query.js';
import { MONEY_TOOLS } from '../src/lib/money-query-contract.js';

const from = '2026-10-01', through = '2026-10-31', dates = { from, through };
const long = { period_from: from, period_to: through };
const summary = { preset: 'summary', measure: 'spent' };
function fixture(t) {
  const f = book(t);
  t.mock.method(Date, 'now', () => NOW);
  f.account('cash');
  f.coverage('cash');
  f.row('cash', 3100, { memo: 'Office supplies' });
  f.row('cash', 8500, { day: '2026-09-30' });
  return f;
}

for (const [where, call] of SURFACES) test(where + ' accepts either date pair on the first call', async t => {
  const f = fixture(t);
  for (const range of [dates, long, { ...dates, ...long }, { from, period_to: through }, { from, to: through }]) {
    const { payload: result } = await call(f.env, 'brain_money_query', { ...summary, ...range });
    assert.equal(result.rows?.[0]?.cents, 3100);
    assert.deepEqual(result.period, { from, to: through });
  }
  const { payload } = await call(f.env, 'brain_money_query', { ...summary, ...dates, period_to: '2026-10-15' });
  assert.equal(payload.reason, 'date_conflict');
  assert.equal(payload.rows, null);
  assert.match(payload.answer, /dates do not match/i);
});

test('both spellings reach the summary, balances and bill search schemas and queries', async t => {
  const f = fixture(t);
  for (const args of [summary, { preset: 'balances' }, { preset: 'find_payment', amount: '31.00' }]) {
    const schema = MONEY_TOOLS[0].inputSchema.oneOf.find(x => x.properties.preset?.const === args.preset);
    for (const field of Object.keys({ ...long, ...dates })) assert.ok(field in schema.properties, args.preset + ' ' + field);
    const original = await queryMoney(f.env, { ...args, ...long });
    assert.ok(original.rows?.length || original.matches?.length, args.preset);
    assert.deepEqual(await queryMoney(f.env, { ...args, ...dates }), original);
  }
});

test('a date conflict tells what to fix before reading money and keeps all five parts', async t => {
  const f = fixture(t);
  const spy = t.mock.method(f.env.DB, 'prepare');
  for (const args of [summary, { preset: 'balances' }, { preset: 'find_payment', amount: '31.00' },
    { sql: 'SELECT SUM(expense_minor) AS cents FROM txn' }]) {
    for (const different of [{ from: '2026-10-02' }, { through: '2026-10-30' }, { to: '2026-10-29' }]) {
      const bad = await queryMoney(f.env, { ...args, ...dates, ...long, ...different });
      assert.equal(bad.reason, 'date_conflict');
      assert.equal(bad.code, 'MONEY_QUERY_INVALID');
      assert.equal(bad.answer.split('\n').length, 5);
      assert.match(bad.answer, /dates do not match/i);
      assert.equal(bad.confidence.percent, 0);
      assert.equal(bad.rows, null);
    }
  }
  assert.equal(spy.mock.callCount(), 0);
  assert.equal((await queryMoney(f.env, { ...summary, ...long })).rows[0].cents, 3100);
  assert.ok(spy.mock.callCount() > 0);
});

test('a bounded bank history read with either spelling returns the same entries', async t => {
  const f = fixture(t);
  const sql = "SELECT amount_minor FROM fin_transactions WHERE posted_on BETWEEN '2026-10-01' AND '2026-10-31'";
  for (const range of [long, dates, { ...dates, ...long }]) {
    const result = await queryMoney(f.env, { sql, ...range });
    assert.deepEqual(result.rows.map(r => r.amount_minor), [3100]);
  }
});

test('a repeated matching endpoint and a support read can use either spelling', async t => {
  const f = fixture(t);
  const sql = "SELECT currency,SUM(expense_minor) AS cents FROM txn WHERE posted_on BETWEEN '2026-10-01' AND '2026-10-31' AND expense_minor>0 GROUP BY currency";
  const head = await queryMoney(f.env, { sql, ...long });
  assert.equal(head.rows[0].cents, 3100);
  assert.ok(head.certificate);
  const detail = sql.replace('currency,SUM(expense_minor) AS cents', 'id,expense_minor').replace('GROUP BY currency', 'ORDER BY id');
  for (const range of [long, dates, { ...dates, period_from: from }, { ...dates, period_to: through }]) {
    const result = await queryMoney(f.env, { sql: detail, supports: head.certificate, ...range });
    assert.equal(result.rows[0].expense_minor, 3100);
    assert.equal(result.support.consistent_with_certificate, true, JSON.stringify([range, result.support.inconsistencies]));
  }
});

test('an earlier history scan preserves the exact SQL period without guessing between answer dates', async t => {
  const f = fixture(t);
  const spy = t.mock.method(f.env.DB, 'prepare');
  const wider = { ...long, from: '2026-09-01', through };
  const sql = "SELECT currency,SUM(expense_minor) AS cents FROM txn WHERE posted_on BETWEEN '2026-10-01' AND '2026-10-31' AND expense_minor>0 GROUP BY currency";
  for (const body of [
    { ...summary, ...wider },
    { ...wider, sql: 'SELECT SUM(expense_minor) AS cents FROM txn' },
    { ...wider, sql: sql.replace('2026-10-01', '2026-09-01') },
    { ...wider, sql, to: '2026-10-30' },
    { ...wider, sql, from: '2026-10-02' },
  ]) {
    const bad = await queryMoney(f.env, body);
    assert.equal(bad.reason, 'date_conflict');
    assert.equal(bad.answer.split('\n').length, 5);
    assert.equal(bad.rows, null);
  }
  assert.equal(spy.mock.callCount(), 0);
  const result = await queryMoney(f.env, { sql, ...wider });
  assert.equal(result.rows?.[0]?.cents, 3100, 'the earlier posting is evidence only');
  assert.ok(spy.mock.callCount() > 0);
});
