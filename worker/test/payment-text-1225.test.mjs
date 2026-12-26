import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers/clean-money-fixture.mjs';
import { handleMcp } from '../src/lib/mcp-endpoint.js';
import { queryMoney } from '../src/lib/money-query.js';

const now = () => Date.parse('2026-12-22T18:00:00Z');
function payment(t, payee, memo = null) {
  const f = fixture(t);
  f.account('checking');
  f.row('payment', 'checking', 14653, { day: '2026-11-14', direction: 'outflow', payee, memo });
  return body => queryMoney(f.env, body, { now });
}
const find = { preset: 'find_payment', amount: '146.53', date: '2026-11-12' };
const list = { sql: 'SELECT COALESCE(payee,description) AS payee,description,payee AS merchant,amount_minor FROM txn ORDER BY id' };

test('the bill answer hides only the long bank number, after searching the original spelling', async t => {
  const read = payment(t, 'Example Supply INV 1234567890 TRACE 710012345678');
  const bill = await read({ ...find, reference: '1234567890' });
  assert.equal(bill.status, 'found');
  assert.equal(bill.rows[0].amount_minor, 14653);
  assert.match(bill.answer, /INV 1234567890 TRACE …5678/);
  assert.doesNotMatch(JSON.stringify(bill), /710012345678/);
  const own = await read({ ...find, reference: '710012345678' });
  assert.equal(own.status, 'found');
  assert.match(own.rows[0].bank_name, /TRACE 710012345678/);
});

test('a posted list keeps exact cents and check numbers but hides long numbers in bank text', async t => {
  const read = payment(t, 'Example Shop 00421 CONF 901234567890', 'Check Paid #0000000101 ACCT 7314-6152-4172');
  const result = await read(list);
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].amount_minor, 14653);
  assert.equal(result.rows[0].payee, 'Example Shop 00421 CONF …7890');
  assert.equal(result.rows[0].description, 'Check Paid #0000000101 ACCT …4172');
  assert.doesNotMatch(JSON.stringify(result), /901234567890|7314-6152/);
});

test('tax rows and subtotals use the same display rule without combining different payees', async t => {
  const f = fixture(t);
  f.account('checking');
  for (const [i, payee] of ['IRS USATAXPYMT 270612345678901', 'IRS USATAXPYMT 843712345678901', null].entries()) {
    f.row('tax-' + i, 'checking', 10000 + i, { day: '2026-11-14', direction: 'outflow', payee, memo: 'IRS TAX PMT ACCOUNT 101010101010' });
  }
  const result = await queryMoney(f.env, { preset: 'tax_payments', year: 2026 }, { now });
  assert.equal(result.rows.length, 3);
  assert.equal(result.posting_year_totals[0].total_minor, 30003);
  assert.deepEqual(result.groups.map(g => g.subtotal_minor), [10000, 10001, 10002]);
  assert.equal(result.groups[0].payee, 'IRS USATAXPYMT …8901');
  assert.equal(result.rows[2].description, 'IRS TAX PMT ACCOUNT …1010');
  assert.doesNotMatch(JSON.stringify(result), /12345678901|101010101010/);
});

test('no unrequested account number in either copy of any of the three tool replies', async t => {
  t.mock.method(Date, 'now', now);
  const f = fixture(t);
  f.account('checking');
  f.row('payment', 'checking', 14653, { day: '2026-11-14', direction: 'outflow', payee: 'IRS USATAXPYMT 720012345678' });
  const url = new URL('https://unit.test/mcp');
  for (const args of [find, list, { preset: 'tax_payments', year: 2026 }]) {
    const remote = await handleMcp(f.env, new Request(url, { method: 'POST', body: JSON.stringify({
      id: 1, method: 'tools/call', params: { name: 'brain_money_query', arguments: args },
    }) }), url, { grant: { profile: 'librarian' } });
    const { result } = await remote.json();
    for (const reply of [result.structuredContent, JSON.parse(result.content[0].text)]) {
      assert.equal(reply.rows[0].amount_minor, 14653);
      assert.match(JSON.stringify(reply), /…5678/);
      assert.doesNotMatch(JSON.stringify(reply), /720012345678/);
    }
  }
});

test('a requested reference at the far end of a long bank name fits in the quote', async t => {
  const reference = '501234567890123';
  const read = payment(t, 'Example Service Center CHECK PAID #0000000101 ACH ACCOUNT ' + reference);
  const result = await read({ ...find, reference });
  assert.equal(result.status, 'found');
  assert.ok(result.rows[0].bank_name.length <= 60);
  assert.ok(result.rows[0].bank_name.includes(reference));
  assert.ok(result.answer.includes(reference));
});
