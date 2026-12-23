// "did the supplier give back the milk money": the refund was found, and two later bills TO the
// supplier were called money that "came back". The owner then read two deposits that never were.
// All names and amounts are made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers/clean-money-fixture.mjs';
import { queryMoney } from '../src/lib/money-query.js';

const NOW = Date.parse('2026-12-22T18:00:00Z');
const ask = (f, args) => queryMoney(f.env, { preset: 'find_payment', ...args }, { now: () => NOW });

test('later bills to a supplier are not called money that came back after its refund', async t => {
  const f = fixture(t);
  f.env.BRAIN_TIMEZONE = 'America/Phoenix';
  f.account('checking', { mask: '6632' });
  const row = (uid, cents, day, direction, payee) => f.row(uid, 'checking', cents, { day, direction, payee });
  row('refund', 31_240, '2026-11-12', 'inflow', 'Fernhill Foods');
  row('bill-1', 122_606, '2026-11-17', 'outflow', 'Fernhill Foods');
  row('bill-2', 51_685, '2026-11-17', 'outflow', 'Fernhill Foods');
  const refund = { amount: '312.40', name: 'Fernhill Foods', date: '2026-11-10', direction: 'inflow' };
  const got = await ask(f, refund);
  assert.equal(got.status, 'found');
  assert.match(got.answer, /\$312\.40 on November 12/);
  assert.doesNotMatch(got.answer, /came back|1,226\.06|516\.85/);

  // Money in that the bank itself took back is still said.
  row('reversal', 10_000, '2026-11-20', 'outflow', 'Fernhill Foods reversal');
  assert.match((await ask(f, refund)).answer, /Later \$100\.00 came back on November 20 from the same name/);
  // And for a bill the owner paid, a later refund from the seller is still said.
  row('refund-2', 2_000, '2026-11-25', 'inflow', 'Fernhill Foods');
  assert.match((await ask(f, { amount: '1226.06', name: 'Fernhill Foods', date: '2026-11-15' })).answer, /Later \$20\.00 came back on November 25/);
});
