// "does the invoice from Fernhill Arizona match what I paid": two tax payments to the Arizona Department
// of Revenue were called payments to Fernhill Arizona. The name of a state joins very different
// businesses. All amounts and business names are made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers/clean-money-fixture.mjs';
import { queryMoney } from '../src/lib/money-query.js';

const NOW = Date.parse('2026-12-22T18:00:00Z');
const ask = (f, args) => queryMoney(f.env, { preset: 'find_payment', ...args }, { now: () => NOW });

test('a business and a tax office in the same state are not the same payee', async t => {
  const f = fixture(t);
  f.env.BRAIN_TIMEZONE = 'America/Phoenix';
  f.account('checking', { mask: '6632' });
  const row = (uid, cents, day, payee) => f.row(uid, 'checking', cents, { day, direction: 'outflow', payee });
  row('tax', 105_955, '2026-12-21', 'Arizona Department of Revenue');
  row('food', 84_168, '2026-12-20', 'Fernhill Arizona');
  const got = await ask(f, { amount: '1846.20', name: 'Fernhill Arizona', date: '2026-12-18' });
  assert.equal(got.status, 'not_found');
  assert.match(got.answer, /You did pay them other amounts: \$841\.68 on December 20/);
  assert.doesNotMatch(JSON.stringify(got), /1,059\.55|Department of Revenue/);

  // The office itself is still found by its own name, and a first name that is also a state still helps.
  assert.match((await ask(f, { amount: '1059.55', name: 'Arizona Department of Revenue' })).answer, /\$1,059\.55 on December 21/);
  row('person', 12_000, '2026-12-19', 'ZELLE Virginia W');
  assert.match((await ask(f, { amount: '999.00', name: 'Virginia Wells' })).answer, /\$120\.00 on December 19/);
});
