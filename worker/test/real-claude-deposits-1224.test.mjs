// Found with a real Claude (REALCLAUDE82A-1224). "how much came in last month"
// was answered with the deposits total: money the owner moved and the card and
// loan payments that arrived were in it, while the answer called them left out.
import test from 'node:test';
import assert from 'node:assert/strict';
import { handleMcp } from '../src/lib/mcp-endpoint.js';
import { queryMoney } from '../src/lib/money-query.js';
import { MONEY_TOOLS } from '../src/lib/money-query-contract.js';
import { book, FROM, TO } from './helpers/moneyscope-fixture.mjs';

const ask = { preset: 'summary', measure: 'deposits', period_from: FROM, period_to: TO, account_slugs: ['operating', 'card'], include_coverage: true };

test('a deposits total says what it is made of and does not call that money left out', async t => {
  const f = book(t);
  const deposits = await queryMoney(f.env, ask);
  assert.deepEqual(deposits.rows.map(row => row.cents), [212000]);
  assert.deepEqual(deposits.deposit_parts, ['business: $2,120.00 = $1,120.00 not matched to a payment out of the owner\'s other accounts within three days' +
    " + $850.00 moved in from the owner's own accounts + $150.00 card payments arriving on a card"]);
  assert.equal(deposits.excluded_movements, undefined, 'they are in the total');

  const received = await queryMoney(f.env, { ...ask, measure: 'received' });
  assert.deepEqual(received.rows.map(row => row.cents), [112000], 'with no possible move, the part from outside is the received measure');
  assert.equal(received.deposit_parts, undefined);
  assert.ok(received.excluded_movements.row_count > 0, 'what came in leaves them out and says so');
});

test('a loan payment that arrives and a refund are named, and each side adds up to its own row', async t => {
  const f = book(t);
  f.account('truck-loan', { mode: 'manual', entity: 'business', mask: '1103', kind: 'loan' });
  f.row('loan-paid', 'operating', 9000, { day: '2026-09-10', direction: 'outflow', payee: 'Truck loan', memo: 'Loan payment', category: 'LOAN_PAYMENTS' });
  f.row('loan-got', 'truck-loan', 9000, { day: '2026-09-10', memo: 'Loan payment received - thank you', category: 'LOAN_PAYMENTS' });
  f.row('refund', 'card', 2500, { day: '2026-09-12', payee: 'Outside supplier', memo: 'Refund supplies', category: 'OFFICE_SUPPLIES' });
  f.row('gift', 'personal', 3100, { day: '2026-09-14', payee: 'Outside friend', memo: 'Invoice receipt', category: 'SALES' });
  const { account_slugs, ...whole } = ask, deposits = await queryMoney(f.env, whole);
  const text = deposits.deposit_parts.join('\n');
  assert.equal(deposits.deposit_parts.length, deposits.rows.length);
  assert.match(text, /^business: .*\$90\.00 loan payments arriving on a loan/m);
  assert.match(text, /^business: .*\$25\.00 refunds/m);
  assert.match(text, /^personal: .*\$31\.00 not matched to a payment out of the owner's other accounts within three days/m);
  const cents = said => Math.round(Number(said.replace(/[$,]/g, '')) * 100);
  for (const [index, row] of deposits.rows.entries()) {
    const [total, ...parts] = deposits.deposit_parts[index].match(/\$[\d,]+\.\d\d/g).map(cents);
    assert.equal(total, row.cents);
    assert.equal(parts.reduce((sum, part) => sum + part, 0), row.cents, 'the parts add up to the total');
  }
});

test('the chat gets the parts, and the measure words send "what came in" to received', async t => {
  const f = book(t), url = new URL('https://fixture.invalid/mcp');
  const message = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'brain_money_query', arguments: ask } };
  const response = await handleMcp(f.env, new Request(url, { method: 'POST', body: JSON.stringify(message) }), url,
    { grant: { profile: 'librarian' }, transport: { message, modern: true } });
  const { structuredContent } = (await response.json()).result;
  assert.match(structuredContent.deposit_parts[0], /\$1,120\.00 not matched to a payment out of the owner's other accounts within three days/);
  assert.equal(structuredContent.excluded_movements, undefined);

  const { measure } = MONEY_TOOLS.find(tool => tool.name === 'brain_money_query').inputSchema.properties;
  assert.match(measure.description, /received for what came in, was taken in, made or earned/);
  assert.match(measure.description, /deposits only when the owner asks for deposits/);
});

// CHETJOURNEY12-1224: a $200 checking-to-savings move whose pair was not proved
// was stated as money from outside, while the same answer flagged it as a transfer.
test('a credit that may be the owner\'s own move is not called money from outside', async t => {
  const f = book(t);
  f.row('own-out', 'personal', 20000, { day: '2026-09-15', direction: 'outflow', payee: 'Personal move', memo: 'Outgoing' });
  f.row('own-in', 'operating', 20000, { day: '2026-09-17', payee: 'Business move', memo: 'Incoming' });
  f.row('late-out', 'personal', 7700, { day: '2026-09-10', direction: 'outflow', payee: 'Corner shop', memo: 'Purchase' });
  f.row('late-in', 'operating', 7700, { day: '2026-09-14', payee: 'Outside client', memo: 'Invoice receipt', category: 'SALES' });
  const deposits = await queryMoney(f.env, ask);
  assert.deepEqual(deposits.rows.map(row => row.cents), [239700], 'the total itself does not change');
  assert.deepEqual(deposits.deposit_parts, ['business: $2,397.00 = $1,197.00 not matched to a payment out of the owner\'s other accounts within three days' +
    " + $850.00 moved in from the owner's own accounts" +
    " + $200.00 that may be the owner's own money moved between accounts (payments out of the same size left another account within three days)" +
    ' + $150.00 card payments arriving on a card']);
});

// INCOMEW-1224: 4 card purchases of $49 explained 124 sales of $49, so $6,076.00
// of customer money was said to be perhaps the owner's own.
test('one payment out explains at most one credit of the same amount', async t => {
  const f = book(t), day = n => `2026-09-${String(10 + n % 10).padStart(2, '0')}`;
  for (let n = 0; n < 40; n++) f.row('sale-' + n, 'operating', 4900, { day: day(n), payee: 'Client ' + n, memo: 'Invoice receipt', category: 'SALES' });
  for (let n = 0; n < 4; n++) f.row('buy-' + n, 'card', 4900, { day: day(n * 2), direction: 'outflow', payee: 'Shop ' + n, memo: 'Purchase supplies', category: 'OFFICE_SUPPLIES' });
  const deposits = await queryMoney(f.env, ask), received = await queryMoney(f.env, { ...ask, measure: 'received' });
  assert.deepEqual(received.rows.map(row => row.cents), [112000 + 40 * 4900]);
  assert.match(deposits.deposit_parts[0], /= \$2,884\.00 not matched to a payment out of the owner's other accounts within three days /);
  assert.match(deposits.deposit_parts[0], /\$196\.00 that may be the owner's own money/);
});

test('moves between three accounts, or with different delays, use every payment out', async t => {
  const f = book(t), all = { preset: 'summary', measure: 'deposits', period_from: FROM, period_to: TO };
  const move = (uid, slug, day, direction) => f.row(uid, slug, 77700, { day, direction, memo: 'Transfer' });
  move('a-out', 'personal', '2026-09-10', 'outflow'); move('a-in', 'other-bank', '2026-09-10', 'inflow');
  move('b-out', 'reserve', '2026-09-10', 'outflow'); move('b-in', 'reserve', '2026-09-10', 'inflow');
  const slugs = ['personal', 'other-bank', 'reserve'];
  assert.deepEqual((await queryMoney(f.env, { ...all, account_slugs: slugs })).deposit_parts,
    ["personal: $1,554.00 = $1,554.00 that may be the owner's own money moved between accounts (payments out of the same size left another account within three days)"]);
});

test('a sale of the same amount does not take the place of a credit the bank words as a transfer', async t => {
  const f = book(t);
  f.row('same-sale', 'operating', 77700, { day: '2026-09-10', payee: 'Outside customer B', memo: 'Invoice receipt', category: 'SALES' });
  f.row('own-out', 'personal', 77700, { day: '2026-09-10', direction: 'outflow', memo: 'Transfer' });
  f.row('own-in', 'reserve', 77700, { day: '2026-09-11', memo: 'Transfer' });
  const parts = (await queryMoney(f.env, { preset: 'summary', measure: 'deposits', period_from: FROM, period_to: TO, account_slugs: ['operating', 'reserve'] })).deposit_parts;
  assert.match(parts.find(line => line.startsWith('personal')), /^personal: \$777\.00 = \$777\.00 that may be the owner's own money/);
  assert.doesNotMatch(parts.find(line => line.startsWith('business')), /may be the owner's own money/);
});

test('a payment out that already reads as an own move and waits for its other half is found', async t => {
  const f = book(t);
  f.row('own-out', 'personal', 50000, { day: '2026-09-10', direction: 'outflow', memo: 'Online transfer to savings 2202' });
  f.row('own-in', 'reserve', 50000, { day: '2026-09-11', memo: 'Deposit' });
  const { deposit_parts: parts } = await queryMoney(f.env, { preset: 'summary', measure: 'deposits', period_from: FROM, period_to: TO, account_slugs: ['reserve'] });
  assert.equal(parts.length, 1);
  assert.match(parts[0], /^personal: \$500\.00 = \$500\.00 that may be the owner's own money/);
});
