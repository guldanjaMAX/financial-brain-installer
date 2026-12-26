import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './helpers/clean-money-fixture.mjs';
import { answerSelfcheck } from '../src/lib/answer-selfcheck.js';
import { answerSelfcheckLines, readAnswerSelfcheck } from '../../operations/answer-selfcheck.mjs';
import { queryMoney } from '../src/lib/money-query.js';

// All data is made up. A December run: "last month" is November.
const now = () => Date.parse('2026-12-13T21:50:00Z');
const cited = async () => true;
const CLIENT = 250000, MOVE = 90000;
const NOTE = /may be money moved between your own accounts/u;

function book(t, { out, into, day = '2026-11-12', outDay = day } = {}) {
  const f = fixture(t);
  f.run("INSERT INTO install_state(id,client_slug,product_version,installed_at) VALUES (1,'fixture','0.0.0','2026-01-01')");
  f.account('checking-one');
  f.account('savings-two', { kind: 'savings', mask: '2222' });
  f.row('client', 'checking-one', CLIENT, { day: '2026-11-05', payee: 'Synthetic client', memo: 'INVOICE 7' });
  if (out) f.row('out', 'checking-one', MOVE, { day: outDay, direction: 'outflow', ...out });
  if (into) f.row('in', 'savings-two', MOVE, { day, ...into });
  return f;
}
const check = async (f, question) => (await answerSelfcheck(f.env, { now, retrieve: cited, question })).money[0];
const income = (f, from = '2026-11-01', through = '2026-11-30') => queryMoney(f.env, { from, through,
  sql: `SELECT currency,SUM(income_minor) AS income_minor FROM txn WHERE posted_on BETWEEN '${from}' AND '${through}' GROUP BY currency` }, { now });

for (const [name, out, into, days = {}, prepare = () => {}] of [
  ['the bank gives no words', {}, {}],
  ['plain withdrawal and deposit', { memo: 'WITHDRAWAL' }, { memo: 'DEPOSIT' }],
  ['a transfer that names no account', { memo: 'ONLINE TRANSFER' }, { memo: 'ONLINE TRANSFER' }],
  ['product names the Brain does not know', { memo: 'Online Transfer to Performance Plus' }, { memo: 'Online Transfer from Everyday Select' }],
  ['the same person on both sides', { memo: 'ZELLE TO SAMPLE OWNER', payee: 'Sample Owner' }, { memo: 'ZELLE FROM OWNER SAMPLE', payee: 'Sample Owner' }],
  ['a check to himself', { memo: 'CHECK 1042' }, { memo: 'MOBILE DEPOSIT' }],
  ['one line names a product, the other only says transfer', { memo: 'ONLINE TRANSFER' }, { memo: 'ONLINE TRANSFER FROM EVERYDAY SELECT' }],
  ['Zelle on both sides, no name on one', { memo: 'ZELLE PAYMENT' }, { memo: 'ZELLE FROM SAMPLE PERSON' }],
  ['three days apart, over the month end', { memo: 'WITHDRAWAL' }, { memo: 'DEPOSIT' }, { outDay: '2026-10-30', day: '2026-11-02' }],
  ['the other account is not in the Brain', null, { memo: 'ONLINE TRANSFER FROM CHK 7777' }],
  ['the other bank is not in the Brain', null, { memo: 'TRANSFER FROM ALLY BANK SAVINGS' }],
  ['his own company is named', null, { memo: 'TRANSFER FROM SAMPLE SHOP LLC' }, {},
    f => f.run("UPDATE fin_entities SET legal_name='Sample Shop, LLC' WHERE entity_slug='household'")],
  ['the bank calls it an account transfer', null, { memo: 'DEPOSIT', category: 'TRANSFER_IN_ACCOUNT_TRANSFER' }],
]) {
  test(`900 moved between own accounts is not settled, never a pass: ${name}`, async t => {
    const f = book(t, { out, into, ...days });
    prepare(f);
    const answer = await income(f);
    assert.deepEqual(answer.rows.map(row => ({ ...row })), [{ currency: 'USD', income_minor: CLIENT + MOVE }],
      'the best figure still comes back, and the 900 is not dropped');
    const row = await check(f, 1);
    assert.deepEqual([row.pass, row.difference, row.coverage, row.reason, row.reason_code],
      [false, 'unknown', 'incomplete', 'own_transfer_unproved', 'FIGURE_UNAVAILABLE']);
    assert.doesNotMatch(JSON.stringify(row), /90000|250000|900|Synthetic|Sample|2222|7777/u);
  });
}

for (const [name, out, into, prepare = () => {}] of [
  ['a client on the invoice, and rent of the same amount', { memo: 'RENT', payee: 'Synthetic landlord' }, { memo: 'INVOICE 12', payee: 'Second client' }],
  ['a client by wire transfer', null, { memo: 'WIRE TRANSFER FROM SECOND CLIENT', payee: 'Second client' }],
  ['a client whose name is only in the bank text', null, { memo: 'TRANSFER FROM SECOND CLIENT' }],
  ['a payment platform', null, { memo: 'STRIPE TRANSFER', payee: 'Stripe' }],
  ['a payment platform whose own account is in the Brain', null, { memo: 'STRIPE TRANSFER' },
    f => f.account('stripe', { kind: 'merchant', mask: null })],
  ['a wire from outside with no name', null, { memo: 'INCOMING WIRE TRANSFER' }],
  ['a nameless deposit and a named purchase of the same amount', { memo: 'POS PURCHASE', payee: 'Synthetic supplier' }, { memo: 'MOBILE DEPOSIT' }],
  ['two people by Zelle for the same amount', { memo: 'ZELLE TRANSFER TO SYNTHETIC HELPER' }, { memo: 'ZELLE TRANSFER FROM SECOND CLIENT' }],
  ['a client named by Zelle, and a numbered check of the same amount', { memo: 'CHECK 1042' }, { memo: 'ZELLE FROM SECOND CLIENT' }],
  ['a client named by wire, and cash of the same amount', { memo: 'ATM WITHDRAWAL' }, { memo: 'WIRE FROM SECOND CLIENT' }],
  ['a client named in a transfer, and a numbered check of the same amount', { memo: 'CHECK 1044' }, { memo: 'TRANSFER FROM SECOND CLIENT' }],
  ['a deposit with no name, and a helper paid the same amount by Zelle', { memo: 'ZELLE TO SYNTHETIC HELPER' }, { memo: 'MOBILE DEPOSIT' }],
  ['a deposit the owner confirmed as income', null, { memo: 'TRANSFER', category: 'Sales income' }],
  ['a deposit with no words and no equal payment', null, { memo: 'DEPOSIT' }],
  ['equal amounts more than three days apart', { memo: 'WITHDRAWAL', day: '2026-11-20' }, { memo: 'DEPOSIT' }],
  ['a client whose own books are in the Brain', { memo: 'WITHDRAWAL' }, { memo: 'DEPOSIT' },
    f => f.run("UPDATE fin_entities SET relationship='counterparty' WHERE entity_slug='business'")],
]) {
  test(`true income still passes: ${name}`, async t => {
    const f = book(t, { out, into });
    prepare(f);
    const row = await check(f, 1);
    assert.deepEqual([row.pass, row.difference, row.reason, row.reason_code], [true, 'none', undefined, 'CHECK_OK']);
  });
}

test('a busy month of named Zelle clients and numbered checks in round sums still passes', async t => {
  const f = book(t), day = n => `2026-11-${String(1 + n % 28).padStart(2, '0')}`;
  for (let n = 0; n < 40; n++) f.row(`zelle-${n}`, 'savings-two', 2500 * (4 + n * 7 % 20), { day: day(n), memo: `ZELLE FROM ${['ADA', 'BEN', 'CORA', 'DOV'][n % 4]} SYNTHETIC` });
  for (let n = 0; n < 30; n++) f.row(`check-${n}`, 'checking-one', 2500 * (4 + n * 3 % 20), { day: day(n), direction: 'outflow', memo: `CHECK ${2000 + n}` });
  for (const question of [1, 5]) assert.equal((await check(f, question)).pass, true, `question ${question}`);
});

test('an owner with no transfers sees no new warning on any question', async t => {
  const f = book(t);
  f.row('supplier', 'checking-one', 40000, { day: '2026-11-20', direction: 'outflow', payee: 'Synthetic supplier' });
  const { money } = await answerSelfcheck(f.env, { now, retrieve: cited });
  assert.deepEqual(money.filter(row => row.reason === 'own_transfer_unproved'), []);
  assert.deepEqual([1, 2, 5].map(question => money[question - 1].pass), [true, true, true]);
  assert.doesNotMatch(answerSelfcheckLines({ money, document: true }, { details: true }).join('\n'), NOTE);
});

test('a proved transfer is left out of income and the check passes', async t => {
  const f = book(t, { out: { memo: 'TRANSFER TO ACCOUNT 2222' }, into: { memo: 'TRANSFER FROM ACCOUNT 1111' } });
  assert.equal((await income(f)).rows[0].income_minor, CLIENT);
  assert.equal((await check(f, 1)).pass, true);
});

test('both halves of one linked account are not two accounts', async t => {
  const f = book(t);
  f.account('old-file', { mode: 'manual' });
  f.link('old-file', 'checking-one');
  f.row('paid', 'old-file', MOVE, { day: '2026-11-10', direction: 'outflow', memo: 'WITHDRAWAL' });
  f.row('deposit', 'checking-one', MOVE, { day: '2026-11-12', memo: 'DEPOSIT' });
  const row = await check(f, 1);
  assert.notEqual(row.reason, 'own_transfer_unproved');
});

test('the income of three months back, the largest payer and the repeated deposit are held to the same rule', async t => {
  const f = book(t);
  for (const month of ['09', '10', '11']) {
    f.row('out-' + month, 'checking-one', 400000, { day: `2026-${month}-12`, direction: 'outflow', memo: 'WITHDRAWAL' });
    f.row('in-' + month, 'savings-two', 400000, { day: `2026-${month}-12`, memo: 'DEPOSIT' });
    f.row('fee-' + month, 'checking-one', 30000, { day: `2026-${month}-15`, payee: 'Synthetic client B', memo: 'INVOICE' });
  }
  for (const question of [1, 5, 8, 9]) {
    const row = await check(f, question);
    assert.deepEqual([row.pass, row.reason], [false, 'own_transfer_unproved'], `question ${question}`);
  }
  // A named client is the largest payer: the 900 elsewhere does not touch that answer.
  const other = book(t, { out: { memo: 'WITHDRAWAL' }, into: { memo: 'DEPOSIT' } });
  assert.equal((await check(other, 5)).pass, true);
});

test('a look for own transfers that fails is not a pass, and a real difference still needs a review', async t => {
  const f = book(t, { into: { memo: 'DEPOSIT' } });
  const changed = await answerSelfcheck(f.env, { now, retrieve: cited, question: 1, query: async (...args) => {
    const result = await queryMoney(...args);
    result.rows[0].figure += 1;
    return result;
  } });
  assert.equal(changed.money[0].reason_code, 'FIGURE_MISMATCH');
  const prepare = f.env.DB.prepare.bind(f.env.DB);
  f.env.DB.prepare = sql => {
    if (sql.includes('AS out_payee')) throw new Error('D1_ERROR: synthetic');
    return prepare(sql);
  };
  const row = await check(f, 1);
  assert.deepEqual([row.pass, row.coverage, row.reason, row.reason_code], [false, 'incomplete', 'oracle_unavailable', 'SELFCHECK_QUERY_FAILED']);
});

test('the owner reads one calm reason, and the help rows keep the finer one', async t => {
  const f = book(t, { out: { memo: 'WITHDRAWAL' }, into: { memo: 'DEPOSIT' } });
  const { lines, state, diagnostics } = await readAnswerSelfcheck({ baseUrl: async () => 'https://brain.invalid', resolveKey: () => 'synthetic',
    perQuestion: true, details: true, now: Date.now, request: async (_url, init) => {
      const { question } = JSON.parse(init.body);
      return Response.json(await answerSelfcheck(f.env, { now, retrieve: cited, question }));
    } });
  assert.equal(state, 'not_finished');
  const line = lines.find(text => text.startsWith('Money answer 1:'));
  assert.match(line, /^Money answer 1: not settled \[/u);
  assert.match(line, NOTE);
  assert.match(line, /It stays counted until a bank record proves the move\. You do not have to do anything\./u);
  assert.doesNotMatch(lines.join('\n'), /90000|900\.00|Synthetic|needs an installer review/u);
  assert.deepEqual(diagnostics[0], { question: 1, status: 'not-checked', reason_code: 'FIGURE_UNAVAILABLE',
    difference: 'unknown', coverage: 'incomplete', reason: 'own_transfer_unproved' });
  assert.equal(Object.hasOwn(diagnostics[1], 'reason'), false);
});
