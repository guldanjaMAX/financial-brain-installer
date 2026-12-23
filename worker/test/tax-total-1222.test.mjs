import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers/clean-money-fixture.mjs';
import { queryMoney } from '../src/lib/money-query.js';
import { boundMoneyMcpReply, moneyReplyBytes } from '../src/lib/money-query-contract.js';
import { structuredMcpResult } from '../src/lib/mcp-tool-results.js';

// A store owner with three shops pays payroll tax every week and sales tax every month: more payments than one reply holds.
// The last step is the one of mcp-endpoint.js: what goes to Claude is cut at 64,000 bytes.
const sent = value => moneyReplyBytes({ jsonrpc: '2.0', id: 1, result: structuredMcpResult('brain_money_query', { content: [{ type: 'text', text: JSON.stringify(value) }] }) });
const list = async (f, options = {}) => boundMoneyMcpReply(await queryMoney(f.env, { preset: 'tax_payments', year: 2026, ...options },
  { now: () => Date.parse('2026-12-22T18:00:00Z') }), sent);
const dayOf = n => new Date(Date.UTC(2026, 0, 2 + n)).toISOString().slice(0, 10);
function year(t, count) {
  const f = fixture(t); f.account('bank');
  for (let i = 0; i < count; i++) f.row(`tax-${i}`, 'bank', 10000 + i, { day: dayOf(i * 2), direction: 'outflow', memo: `IRS USATAXPYMT ${1000 + i}`, payee: 'IRS' });
  return { f, sum: Array.from({ length: count }, (_, i) => 10000 + i).reduce((a, b) => a + b, 0) };
}

for (const max_rows of [undefined, 1000]) test(`the year's tax total is right although the list is cut (max_rows ${max_rows ?? 'not given'})`, async t => {
  const { f, sum } = year(t, 170), result = await list(f, max_rows ? { max_rows } : {});
  assert.equal(result.truncated, true, 'the list itself is cut');
  assert.ok(result.rows.length > 0 && result.rows.length < 170);
  assert.ok(sent(result) <= 64_000, 'the reply still fits');
  assert.deepEqual(result.posting_year_totals?.map(x => [x.currency, x.payments, x.total_minor]), [['USD', 170, sum]]);
  assert.equal(result.groups.reduce((n, g) => n + g.count, 0), result.rows.length, 'the payee subtotals still cover the listed rows only');
});
test('a short list has the same total as its rows', async t => {
  const { f, sum } = year(t, 6), result = await list(f);
  assert.equal(result.truncated, false);
  assert.deepEqual(result.posting_year_totals?.map(x => [x.payments, x.total_minor]), [[6, sum]]);
});
test('copies, payments the owner called not tax, January candidates and other years stay out of the total', async t => {
  const { f, sum } = year(t, 6);
  f.row('not-tax', 'bank', 999900, { day: '2026-05-05', direction: 'outflow', memo: 'IRS USATAXPYMT 77', payee: 'IRS', category: 'not tax' });
  f.row('january', 'bank', 888800, { day: '2027-01-10', direction: 'outflow', memo: 'IRS USATAXPYMT 2026', payee: 'IRS' });
  f.row('last-year', 'bank', 777700, { day: '2025-12-30', direction: 'outflow', memo: 'IRS USATAXPYMT 5', payee: 'IRS' });
  f.row('money-back', 'bank', 666600, { day: '2026-06-06', memo: 'IRS TREAS 310 TAX REF', payee: 'IRS' });
  const result = await list(f), listed = result.rows.reduce((n, r) => n + r.amount_minor, 0);
  assert.equal(listed, sum, 'control: these four are not in the list');
  assert.deepEqual(result.posting_year_totals?.map(x => [x.payments, x.total_minor]), [[6, sum]]);
});
test('two currencies are never added up', async t => {
  const { f } = year(t, 2);
  f.account('euro', { currency: 'EUR' });
  f.row('abroad', 'euro', 5000, { day: '2026-03-03', direction: 'outflow', memo: 'IRS USATAXPYMT 9', payee: 'IRS', currency: 'EUR' });
  const result = await list(f);
  assert.deepEqual(result.posting_year_totals?.map(x => [x.currency, x.payments, x.total_minor]).sort(), [['EUR', 1, 5000], ['USD', 2, 20001]]);
});
