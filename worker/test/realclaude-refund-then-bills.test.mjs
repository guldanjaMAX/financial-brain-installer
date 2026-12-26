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
  const reversal = await ask(f, refund);
  assert.equal(reversal.status, 'maybe');
  assert.match(reversal.answer, /Later \$100\.00 went out on November 20/);
  assert.doesNotMatch(reversal.answer, /came back|went back|1,226\.06|516\.85/);
  assert.match(reversal.answer, /cannot tell whether that return belongs to this bill/);
  // And for a bill the owner paid, a later refund from the seller is still said.
  row('refund-2', 2_000, '2026-11-25', 'inflow', 'Fernhill Foods');
  const bill = await ask(f, { amount: '1226.06', name: refund.name, date: '2026-11-15' });
  assert.match(bill.answer, /Later \$20\.00 came back on November 25/);
  assert.equal(bill.status, 'maybe');
  assert.equal(bill.rows[0].how_sure, 'maybe');
  assert.match(bill.answer, /bank does not say whether this was a refund/);
  assert.doesNotMatch(bill.answer, /looks paid|was paid|\$100\.00 came back/);
});

test('a full reversal of money received went out, including the next step', async t => {
  const f = fixture(t);
  f.account('checking', { mask: '6632' });
  f.row('received', 'checking', 31_240, { day: '2026-11-12', direction: 'inflow', payee: 'Sample Foods' });
  f.row('reversed', 'checking', 31_240, { day: '2026-11-20', direction: 'outflow', payee: 'Sample Foods reversal' });
  const got = await ask(f, { amount: '312.40', name: 'Sample Foods', date: '2026-11-10', direction: 'inflow' });
  assert.equal(got.status, 'came_back');
  assert.equal(got.rows[0].direction, 'inflow');
  assert.match(got.answer, /\$312\.40 went out on November 20/);
  assert.match(got.next_step, /went out/);
  assert.doesNotMatch(got.answer + got.next_step, /came back|went back/);
});

test('a different account or a separate payment description does not undo a bill', async t => {
  const f = fixture(t), payee = 'Sample Foods';
  f.account('checking');
  f.account('savings', { mask: '6632' });
  f.row('bill', 'checking', 31_240, { day: '2026-11-12', direction: 'outflow', payee });
  f.row('deposit', 'savings', 2_000, { day: '2026-11-20', direction: 'inflow', payee });
  f.row('rent', 'checking', 3_000, { day: '2026-11-21', direction: 'inflow', payee, memo: 'Rent received' });
  const got = await ask(f, { amount: '312.40', name: payee, date: '2026-11-10' });
  assert.equal(got.status, 'found');
  assert.equal(got.rows[0].amount_minor, 31_240);
  assert.doesNotMatch(got.answer, /came back|went out|\$20\.00|\$30\.00/);
});
