import test from 'node:test';
import assert from 'node:assert/strict';
import { queryMoney } from '../src/lib/money-query.js';
import { fixture } from './helpers/clean-money-fixture.mjs';

/** One checking account and one card. The card's purchase of 100.00 is always there. */
function book(t, { bank = null, mask = null, kind = 'card' } = {}) {
  const f = fixture(t);
  f.account('chk'); f.account('visa', { kind, mask });
  f.run('UPDATE fin_accounts SET institution=? WHERE account_slug=?', bank, 'visa');
  f.row('buy', 'visa', 10000, { direction: 'outflow', day: '2026-10-01', memo: 'SAFEWAY 1711' });
  const spent = async () => (await f.query('SELECT COALESCE(SUM(expense_minor),0) AS n FROM txn'))[0].n;
  const pay = (paid, thanks = 'PAYMENT THANK YOU', { cents = 45000, day = '2026-10-20', later = day, n = 1, payee = null } = {}) => {
    f.row(`paid-${n}`, 'chk', cents, { direction: 'outflow', day, memo: paid, payee }); if (thanks) f.row(`thanks-${n}`, 'visa', cents, { day: later, memo: thanks });
  };
  return { f, spent, pay };
}

for (const [name, card, paid, thanks] of [
  ['digits', { mask: '7003' }, 'PALO VERDE VISA PAYMENT 7003', 'PAYMENT THANK YOU'],
  ['Chase', { bank: 'Chase' }, 'CHASE CREDIT CRD AUTOPAY 261121', 'AUTOMATIC PAYMENT - THANK YOU'],
  ['Capital One', { bank: 'Capital One' }, 'CAPITAL ONE MOBILE PMT 261121', 'CAPITAL ONE MOBILE PYMT'],
  ['Wells Fargo', { bank: 'Wells Fargo' }, 'WF Credit Card AUTO PAY 261121', 'AUTOMATIC PAYMENT - THANK YOU'],
  ['American Express', { bank: 'American Express' }, 'AMEX EPAYMENT ACH PMT', 'ONLINE PAYMENT - THANK YOU'],
  ['Citi', { bank: 'Citibank' }, 'CITI CARD ONLINE PAYMENT', 'ONLINE PAYMENT, THANK YOU'],
]) test(`${name}: paying the card is not spending a second time`, async t => {
  const { f, spent, pay } = book(t, card);
  pay(paid, thanks, { later: '2026-10-21' });
  assert.equal(await spent(), 10000);
  const row = (await f.query("SELECT estimated,estimate_reason FROM txn WHERE txn_uid='paid-1'"))[0];
  assert.equal(row.estimated, 1, 'it stays marked likely');
});

for (const payee of ['Card Payment', 'Palo Verde Visa', 'Visa', 'Payment'])
  test(`the payee "${payee}" is still the card`, async t => {
    const { spent, pay } = book(t, { mask: '7003', bank: 'Palo Verde Credit Union' });
    pay('PALO VERDE VISA PAYMENT 7003', 'PAYMENT THANK YOU', { payee });
    assert.equal(await spent(), 10000);
  });

// The attacks: each of these must stay counted.
for (const [name, card, paid, thanks, options] of [
  ['the text names no card', { bank: 'Chase', mask: '7003' }, 'ISSUER CREDIT CRD AUTOPAY', 'PAYMENT THANK YOU'],
  ['the issuer matches but the card number conflicts', { bank: 'Chase', mask: '7003' }, 'Payment to Chase card ending in 1234', 'PAYMENT THANK YOU'],
  ['another bank is named', { bank: 'Chase' }, 'DISCOVER E-PAYMENT', 'PAYMENT THANK YOU'],
  ['the card does not say thank you', { mask: '7003' }, 'VISA PAYMENT 7003', 'MERCHANT CREDIT'],
  ['the card is not connected', { mask: '7003' }, 'VISA PAYMENT 7003', null],
  ['the payment came back', { mask: '7003' }, 'VISA PAYMENT 7003 RETURNED', 'PAYMENT THANK YOU'],
  ['a fee for a late payment', { mask: '7003' }, 'LATE PAYMENT FEE CARD 7003', 'PAYMENT THANK YOU'],
  ['the word charge, which may be a fee', { mask: '7003' }, 'ONLINE PAYMENT TO CHARGE CARD 7003', 'PAYMENT THANK YOU'],
  ['the payee is somebody else', { mask: '7003' }, 'VISA PAYMENT 7003', 'PAYMENT THANK YOU', { payee: 'Client unit' }],
  ['a week apart', { mask: '7003' }, 'VISA PAYMENT 7003', 'PAYMENT THANK YOU', { later: '2026-10-27' }],
]) test(`${name}: it stays counted`, async t => {
  const { spent, pay } = book(t, card);
  pay(paid, thanks, options);
  assert.equal(await spent(), 55000);
});
test('a plain bank word such as "First" or "Credit Union" names nobody', async t => {
  const { spent, pay } = book(t, { bank: 'First Credit Union' });
  pay('FIRST CREDIT UNION CARD PAYMENT');
  assert.equal(await spent(), 55000);
});

test('the spending answer explains the amount excluded and how to check it', async t => {
  const { f, pay } = book(t, { mask: '7003' });
  pay('VISA PAYMENT 7003');
  const result = await queryMoney(f.env, { sql: "SELECT SUM(expense_minor) AS spent FROM txn WHERE posted_on BETWEEN '2026-10-01' AND '2026-10-31'" },
    { now: () => Date.parse('2026-11-01T12:00:00Z') });
  assert.equal(result.rows[0].spent, 10000);
  const reason = result.confidence.gaps.flatMap(g => g.reasons || []).find(r => r.reason === 'card_payment_matched_credit_excluded');
  assert.equal(reason.treatment, 'left_out');
  assert.equal(reason.outflow_minor, 45000);
  assert.match(reason.note, /bank.*names.*card.*left.*spending.*statement/i);
});

import { withLedgerAnswer } from '../src/lib/ledger-answer.js';

function spendingBook(t) {
  const f = fixture(t);
  for (const [slug, kind, mask] of [['cash', 'checking', '2001'], ['card', 'card', '2002'], ['loan', 'loan', '2003'], ['save', 'savings', '2004']]) {
    f.account(slug, { kind, mask: null });
    f.run('UPDATE fin_accounts SET label=?,institution=? WHERE account_slug=?', kind + ' (' + mask + ')', 'Example Bank', slug);
    f.coverage(slug, '2026-10-01', '2026-10-31');
  }
  const add = (uid, slug, minor, memo, payee, category) => {
    f.row(uid, slug, Math.abs(minor), { memo, payee, category, direction: minor < 0 ? 'outflow' : 'inflow' });
    f.run("UPDATE fin_transactions SET source_provider='simplefin',source_feed='simplefin:fixture',provenance='feed' WHERE txn_uid=?", uid);
  };
  add('purchase', 'card', -1823, 'GROCERY');
  const ask = async () => {
    const reply = await withLedgerAnswer({ env: { ...f.env, BRAIN_TIMEZONE: 'America/Phoenix' }, question: 'How much did we spend last month',
      grantScope: { all: true }, scopePrincipalKind: 'owner', now: '2026-11-08T12:00:00Z' },
    () => assert.fail('the ledger must answer'));
    const result = await reply.json();
    assert.ok(result.ledger, JSON.stringify([result.code, result.gaps?.map(g => g.reason), Object.keys(result)]));
    assert.equal(result.ledger.kind, 'expense_summary');
    assert.ok(result.ledger.row_count > 0);
    assert.ok(f.calls.some(sql => sql.includes('JOIN fin_transactions')));
    return result;
  };
  const query = async () => queryMoney(f.env, { sql: "SELECT SUM(expense_minor) AS n FROM txn WHERE posted_on BETWEEN '2026-10-01' AND '2026-10-31'" },
    { now: () => Date.parse('2026-11-08T12:00:00Z') });
  return { f, add, ask, query };
}

for (const memo of ['EXAMPLE VISA PAYMENT 2002', 'EXAMPLE CREDIT CARD PAYMENT 2002', 'EXAMPLE CARD PAYMENT 2002'])
  test('spending keeps the purchase and sets aside the acknowledged repayment of ' + memo, async t => {
    const { add, ask, query } = spendingBook(t);
    add('pay', 'cash', -47571, memo, 'Card Payment');
    add('receipt', 'card', 47571, 'PAYMENT THANK YOU', 'Payment Thank You');
    add('move', 'cash', -5700, 'TRANSFER TO SAVINGS 2004');
    add('received', 'save', 5700, 'TRANSFER FROM CHECKING 2001');
    assert.equal((await query()).rows[0].n, 1823);
    const result = await ask();
    assert.equal(result.ledger.expense_total_minor, 1823);
    assert.match(result.answer, /card payment[^\n]+not counted as spending[^\n]+475\.71/i);
    assert.match(result.answer, /transfer[^\n]+not counted as spending[^\n]+57\.00/i);
    assert.equal(result.ledger.complete, false);
  });

test('a loan payment with a matching owned credit is separate from purchase spending on both paths', async t => {
  const { add, ask, query } = spendingBook(t);
  add('pay', 'cash', -92144, 'EXAMPLE HOME LOAN PAYMENT 2003', 'Example Home Loan');
  add('receipt', 'loan', 92144, 'PAYMENT RECEIVED', 'Payment Received');
  const result = await ask(), money = await query();
  assert.deepEqual([result.ledger.expense_total_minor, money.rows[0].n], [1823, 1823]);
  assert.match(result.answer, /loan payment[^\n]+not counted as spending[^\n]+921\.44/i);
  const notice = money.confidence.gaps.flatMap(g => g.reasons || []).find(r => r.reason === 'loan_payment_matched_credit_excluded');
  assert.equal(notice.treatment, 'left_out');
  assert.match(notice.note, /interest/i);
});

test('a processor chargeback is separate from purchases, its fee remains spending', async t => {
  const { add, ask, query } = spendingBook(t);
  add('chargeback', 'cash', -9321, 'SQUARE INC CHARGEBACK', 'Square');
  add('fee', 'cash', -450, 'SQUARE INC CHARGEBACK FEE', 'Square');
  const result = await ask();
  assert.equal((await query()).rows[0].n, 2273);
  assert.equal(result.ledger.expense_total_minor, 2273);
  assert.match(result.answer, /chargeback[^\n]+not counted as spending[^\n]+93\.21/i);
});

for (const issue of ['outside payee', 'different digits', 'two credits', 'two payments', 'fee', 'category', 'no receipt', 'duplicate digits'])
  test('a loan memo cannot hide a debit with ' + issue, async t => {
    const { f, add, ask, query } = spendingBook(t);
    if (issue === 'duplicate digits') f.account('another', { kind: 'loan', mask: '2003' });
    const payment = uid => add(uid, 'cash', -7012, 'EXAMPLE LOAN PAYMENT ' + (issue === 'different digits' ? '2009' : '2003') +
      (issue === 'fee' ? ' FEE' : ''), issue === 'outside payee' ? 'Outside Vendor' : 'Example Loan', issue === 'category' ? 'Groceries' : null);
    payment('pay');
    if (issue === 'two payments') payment('another-pay');
    if (issue !== 'no receipt') add('receipt', 'loan', 7012, 'LOAN PAYMENT RECEIVED');
    if (issue === 'two credits') add('second', 'loan', 7012, 'LOAN PAYMENT RECEIVED');
    const expected = 1823 + (issue === 'two payments' ? 2 : 1) * 7012;
    assert.equal((await ask()).ledger.expense_total_minor, expected);
    assert.equal((await query()).rows[0].n, expected);
  });
