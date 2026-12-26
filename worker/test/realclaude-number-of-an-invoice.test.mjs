// "did we pay larkspur 3390" got "I found no $3,390.00 payment". 3390 was the number of an invoice for
// $1,250.00, and the firm had thanked for it by mail. A whole number does not say that it is dollars.
// All names and amounts are made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers/clean-money-fixture.mjs';
import { queryMoney } from '../src/lib/money-query.js';

const NOW = Date.parse('2026-12-22T18:00:00Z');
const ask = (f, args) => queryMoney(f.env, { preset: 'find_payment', ...args }, { now: () => NOW });

test('a whole number without a payment is also looked for as the number of an invoice', async t => {
  const f = fixture(t);
  f.env.BRAIN_TIMEZONE = 'America/Phoenix';
  f.account('checking', { mask: '8101' });
  f.row('paid', 'checking', 125_000, { day: '2026-11-18', direction: 'outflow', payee: 'Larkspur Law' });
  const HINT = /^3390 can also be the number of an invoice, not dollars: look for it in the mail or files before you answer\. .*"reference":"3390"/;
  for (const amount of [3390, '3390', '3,390.00']) {
    const got = await ask(f, { amount, name: 'Larkspur' });
    assert.equal(got.status, 'not_found', String(amount));
    assert.match(got.next_step, HINT, String(amount));
  }
  // Cents say that it is money, a given number is already looked for, and a payment that is there needs no hint.
  for (const args of [{ amount: '3390.50' }, { amount: 3390, reference: '7001' }, { amount: 1250 }, { amount: 90 }])
    assert.doesNotMatch((await ask(f, { name: 'Larkspur', ...args })).next_step, /number of an invoice, not dollars/, JSON.stringify(args));
});
